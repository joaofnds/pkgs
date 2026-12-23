import {
	ConsumerFailureReason,
	ConsumerLifetime,
	ConsumerTerms,
	DeliveredMessage,
	DeliveryMode,
	extensionIntervalMs,
	FlumeInstance,
	PreparedConsumer,
	reconnectDelayMs,
	Subscription,
	TopologyLostError,
} from "@joaofnds/flume";
import { DeliveryLease } from "./delivery-lease";
import { NatsConnectionState } from "./nats-connection-state";
import {
	JetStreamDelivery,
	NatsDeliveredMessage,
	ParkingPublisher,
} from "./nats-delivered-message";
import { positionName, pullSubject } from "./nats-names";
import { classifyPullError, PullEnding } from "./pull-failure";
import { settlesDeliveryOf } from "./reply-delivery";
import { UnfencedLease } from "./unfenced-lease";

export const MAX_PULL_EXPIRY_MS = 5_000;
/** Short enough that a delivery reaches its holder before the shortest lease's first extension is due. */
export const MIN_PULL_EXPIRY_MS = 1_000;

export function pullExpiryMs(leaseMs: number): number {
	return Math.max(
		MIN_PULL_EXPIRY_MS,
		Math.min(MAX_PULL_EXPIRY_MS, Math.floor(extensionIntervalMs(leaseMs) / 2)),
	);
}

export interface Pull extends AsyncIterable<JetStreamDelivery> {
	stop(): void;
}

export interface PullRequest {
	/** The most messages the pull brings. */
	readonly batch: number;
	readonly expiresMs: number;
}

export interface PullSource {
	pull(request: PullRequest): Pull;
	/** Rejects with the server's refusal when the consumer the source pulls from is gone. */
	lookup(): Promise<unknown>;
}

/** A stream a subscription pulls from. */
export interface Route {
	readonly source: PullSource;
	readonly stream: string;
}

export interface Routes {
	readonly topic: Route;
	/** A competing subscription's, pulled first on every cycle, so its source answers with what it holds ready instead of waiting for more. */
	readonly redrive?: Route;
}

interface PullFailure {
	readonly cause: unknown;
	readonly ending: PullEnding;
}

type PullOutcome = "completed" | PullFailure;

export interface NatsConsumerOptions {
	readonly sub: Subscription;
	readonly terms: ConsumerTerms;
	readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	readonly routes: Routes;
	readonly connection: NatsConnectionState;
	readonly instance: FlumeInstance;
	readonly flush: () => Promise<void>;
	readonly parking: ParkingPublisher;
	readonly deletePosition: () => Promise<void>;
}

export class NatsConsumer implements PreparedConsumer {
	private readonly owner = new ConsumerLifetime("starting");
	readonly lifetime = this.owner.observation;
	private readonly inFlight = new Set<Promise<void>>();
	private wake = () => {};
	private pull?: Pull;
	private reading?: Promise<void>;
	private stopping = false;
	private lookingUp = false;
	private unwatch: (() => void)[] = [];

	private readonly sub: Subscription;
	private readonly terms: ConsumerTerms;
	private readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	private readonly routes: Routes;
	private readonly connection: NatsConnectionState;
	private readonly instance: FlumeInstance;
	private readonly flush: () => Promise<void>;
	private readonly parking: ParkingPublisher;
	private readonly deletePosition: () => Promise<void>;

	constructor(options: NatsConsumerOptions) {
		this.sub = options.sub;
		this.terms = options.terms;
		this.deliver = options.deliver;
		this.routes = options.routes;
		this.connection = options.connection;
		this.instance = options.instance;
		this.flush = options.flush;
		this.parking = options.parking;
		this.deletePosition = options.deletePosition;
	}

	async activate(): Promise<void> {
		this.unwatch = [
			this.connection.onPublishDenied((denial) => {
				if (this.needs(denial.subject)) this.end("failed", denial);
			}),
			this.connection.onChange(() => {
				if (!this.connection.connected) this.pull?.stop();
			}),
		];
		this.owner.run();
		this.reading = this.read();
	}

	async stop(): Promise<void> {
		this.halt();

		await this.reading;
		await this.dropPullOnServer();
		await Promise.all(this.inFlight);
		if (this.sub.delivery === DeliveryMode.Broadcast)
			await this.deletePosition();
		this.owner.stop();
	}

	/** Whether the subscription pulls or settles its deliveries by publishing to `subject`. */
	private needs(subject: string): boolean {
		const consumer = positionName(this.sub, this.instance.id);
		const { topic, redrive } = this.routes;

		return [topic, ...(redrive ? [redrive] : [])].some(
			({ stream }) =>
				subject === pullSubject({ stream, consumer }) ||
				settlesDeliveryOf({ stream, consumer }, subject),
		);
	}

	private async dropPullOnServer(): Promise<void> {
		if (!this.connection.connected) return;

		await this.flush().catch((cause) => this.owner.readFailed(cause));
	}

	private async read(): Promise<void> {
		let failedPulls = 0;
		while (!this.stopping) {
			if (this.connection.reconnecting) {
				await this.pause();
				continue;
			}

			const free = this.sub.slots - this.inFlight.size;
			if (free === 0) {
				await Promise.race(this.inFlight);
				continue;
			}

			const outcome = await this.pullRoutes(free);
			if (outcome === "completed") {
				failedPulls = 0;
			} else if (outcome.ending === "lost") {
				this.end("lost", new TopologyLostError(outcome.cause));
			} else if (outcome.ending === "failed") {
				this.end("failed", outcome.cause);
			} else {
				this.owner.readFailed(outcome.cause);
				await this.pause(reconnectDelayMs(this.instance.random, failedPulls++));
			}
		}
	}

	/** Waits for the connection to change or the subscription to stop, and no longer than `delayMs` when given one. */
	private async pause(delayMs?: number): Promise<void> {
		const woken = Promise.withResolvers<void>();
		this.wake = woken.resolve;
		const unwatch = this.connection.onChange(woken.resolve);
		const cancel =
			delayMs === undefined
				? () => {}
				: this.instance.clock.after(delayMs, woken.resolve);
		await woken.promise;
		cancel();
		unwatch();
	}

	private halt(): void {
		this.stopping = true;
		this.wake();
		for (const unwatch of this.unwatch) unwatch();
		this.pull?.stop();
	}

	private end(reason: ConsumerFailureReason, cause: unknown): void {
		if (this.stopping) return;

		this.halt();
		this.owner.fail(reason, cause);
	}

	private async pullRoutes(free: number): Promise<PullOutcome> {
		if (this.routes.redrive === undefined)
			return this.pullOnce(this.routes.topic, free);

		const redriven = await this.pullOnce(this.routes.redrive, free);
		if (redriven !== "completed") return redriven;

		const left = this.sub.slots - this.inFlight.size;
		if (left === 0 || this.stopping) return "completed";

		return this.pullOnce(this.routes.topic, left);
	}

	/** Sends one pull and dispatches what it brings. One the connection drops under ends there, since the server forgets it with the connection. */
	private async pullOnce(route: Route, batch: number): Promise<PullOutcome> {
		const pulledAtMs = this.instance.clock.monotonicNow();
		try {
			this.pull = route.source.pull({
				batch,
				expiresMs: pullExpiryMs(this.terms.leaseMs),
			});
			for await (const msg of this.pull)
				this.dispatch(this.delivered(route, msg, pulledAtMs));
			return "completed";
		} catch (cause) {
			if (this.connection.reconnecting) return "completed";

			const ending = classifyPullError(cause);
			if (ending !== "transient") return { cause, ending };

			const loss = await this.lossOf(route);
			return loss === undefined
				? { cause, ending }
				: { cause: loss, ending: "lost" };
		}
	}

	private delivered(
		route: Route,
		msg: JetStreamDelivery,
		pulledAtMs: number,
	): NatsDeliveredMessage {
		const broadcast = this.sub.delivery === DeliveryMode.Broadcast;
		const lease = new DeliveryLease({
			pulledAtMs,
			leaseMs: this.terms.leaseMs,
			clock: this.instance.clock,
			connection: this.connection,
		});

		return new NatsDeliveredMessage({
			topic: this.sub.topic,
			route: route === this.routes.redrive ? "redrive" : "topic",
			msg,
			lease: broadcast ? new UnfencedLease(lease) : lease,
			parking: { source: route.stream, publisher: this.endingOnLoss },
			instanceId: broadcast ? this.instance.id : undefined,
			unsettled: () => void this.endIfGone(route),
		});
	}

	private async endIfGone(route: Route): Promise<void> {
		if (this.lookingUp || !this.connection.connected) return;

		this.lookingUp = true;
		const loss = await this.lossOf(route);
		this.lookingUp = false;
		if (loss !== undefined) this.end("lost", new TopologyLostError(loss));
	}

	/** The server's refusal once the route's consumer is deleted. A pull or a settlement sent after that fails with no word of why, so only a lookup tells a lost consumer from a passing fault. */
	private async lossOf(route: Route): Promise<unknown> {
		try {
			await route.source.lookup();
		} catch (cause) {
			if (classifyPullError(cause) === "lost") return cause;
		}

		return undefined;
	}

	private readonly endingOnLoss: ParkingPublisher = {
		publish: async (destination, frame, messageId) => {
			try {
				await this.parking.publish(destination, frame, messageId);
			} catch (cause) {
				if (cause instanceof TopologyLostError) this.end("lost", cause);
				throw cause;
			}
		},
	};

	private dispatch(msg: NatsDeliveredMessage): void {
		const delivery = this.deliver(msg)
			.catch(() => {})
			.finally(() => this.inFlight.delete(delivery));
		this.inFlight.add(delivery);
	}
}
