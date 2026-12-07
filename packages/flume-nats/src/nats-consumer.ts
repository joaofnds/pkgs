import {
	ConsumerFailureReason,
	ConsumerLifetime,
	ConsumerTerms,
	DeliveredMessage,
	DeliveryMode,
	DeliveryRoute,
	extensionIntervalMs,
	FlumeInstance,
	PreparedConsumer,
	reconnectDelayMs,
	Subscription,
	TopologyLostError,
} from "@joaofnds/flume";
import { ConsumerNotification } from "@nats-io/jetstream";
import { DeliveryLease, PullStart } from "./delivery-lease";
import { NatsConnectionState } from "./nats-connection-state";
import {
	JetStreamDelivery,
	Lease,
	NatsDeliveredMessage,
	ParkingPublisher,
} from "./nats-delivered-message";
import { positionName, pullSubject, StreamOrigin } from "./nats-names";
import {
	classifyPullError,
	PullEnding,
	reportsMissingResource,
} from "./pull-failure";
import { UnfencedLease } from "./unfenced-lease";

export const MAX_PULL_EXPIRY_MS = 5_000;
/** The shortest pull expiry the JetStream client accepts. */
export const MIN_PULL_EXPIRY_MS = 1_000;

export function pullExpiryMs(leaseMs: number): number {
	return Math.max(
		MIN_PULL_EXPIRY_MS,
		Math.min(MAX_PULL_EXPIRY_MS, Math.floor(extensionIntervalMs(leaseMs) / 2)),
	);
}

export interface Pull extends AsyncIterable<JetStreamDelivery> {
	status(): AsyncIterable<ConsumerNotification>;
	stop(): void;
}

export interface PullSource {
	fetch(options: { max_messages: number; expires: number }): Promise<Pull>;
	/** Rejects with the server's refusal when the consumer the source pulls from is gone. */
	info(): Promise<unknown>;
}

/** A stream a subscription pulls from, and where its positions come from. */
export interface Route {
	readonly source: PullSource;
	readonly origin: StreamOrigin;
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
	private readonly stopped = Promise.withResolvers<void>();
	private pull?: Pull;
	private reading?: Promise<void>;
	private stopping = false;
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
		const consumer = positionName(this.sub, this.instance.id);
		const routes = [this.routes.topic];
		if (this.routes.redrive !== undefined) routes.push(this.routes.redrive);
		const subjects = new Set(
			routes.map(({ origin }) =>
				pullSubject({ stream: origin.stream, consumer }),
			),
		);
		this.unwatch = [
			this.connection.onPublishDenied((denial) => {
				if (subjects.has(denial.subject)) this.end("failed", denial);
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

	private async dropPullOnServer(): Promise<void> {
		if (!this.connection.connected) return;

		await this.flush().catch((cause) => this.owner.readFailed(cause));
	}

	private async read(): Promise<void> {
		let failedPulls = 0;
		while (!this.stopping) {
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

	private async pause(delayMs: number): Promise<void> {
		const woken = Promise.withResolvers<void>();
		const cancel = this.instance.clock.after(delayMs, woken.resolve);
		const unwatch = this.connection.onReconnect(woken.resolve);
		try {
			await Promise.race([woken.promise, this.stopped.promise]);
		} finally {
			cancel();
			unwatch();
		}
	}

	private halt(): void {
		this.stopping = true;
		this.stopped.resolve();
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

	private async pullOnce(route: Route, free: number): Promise<PullOutcome> {
		const name: DeliveryRoute =
			route === this.routes.redrive ? "redrive" : "topic";
		let missingResource = Promise.resolve(false);
		const start: PullStart = {
			sentAtMs: this.instance.clock.monotonicNow(),
			drops: this.connection.drops,
		};
		try {
			const pull = await route.source.fetch({
				max_messages: free,
				expires: pullExpiryMs(this.terms.leaseMs),
			});
			this.pull = pull;
			missingResource = reportsMissingResource(pull.status());
			if (this.stopping) pull.stop();

			for await (const msg of pull) {
				this.dispatch(
					new NatsDeliveredMessage({
						topic: this.sub.topic,
						route: name,
						msg,
						lease: this.deliveryLease(start),
						parking: { origin: route.origin, publisher: this.endingOnLoss },
						instanceId:
							this.sub.delivery === DeliveryMode.Broadcast
								? this.instance.id
								: undefined,
					}),
				);
			}
			return "completed";
		} catch (cause) {
			if (await missingResource) return { cause, ending: "lost" };

			const ending = classifyPullError(cause);
			if (ending !== "transient") return { cause, ending };

			return this.transientUnlessGone(route, cause);
		}
	}

	/** A pull sent after its consumer was deleted fails with no word of why, so the lookup tells a lost consumer from a passing fault. */
	private async transientUnlessGone(
		route: Route,
		cause: unknown,
	): Promise<PullOutcome> {
		try {
			await route.source.info();
		} catch (lookup) {
			if (classifyPullError(lookup) === "lost")
				return { cause: lookup, ending: "lost" };
		}

		return { cause, ending: "transient" };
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

	private deliveryLease(pull: PullStart): Lease {
		if (this.sub.delivery === DeliveryMode.Broadcast)
			return new UnfencedLease(this.flush);

		return new DeliveryLease({
			pull,
			leaseMs: this.terms.leaseMs,
			clock: this.instance.clock,
			connection: this.connection,
			flush: this.flush,
		});
	}

	private dispatch(msg: NatsDeliveredMessage): void {
		const delivery = this.deliver(msg)
			.catch(() => {})
			.finally(() => this.inFlight.delete(delivery));
		this.inFlight.add(delivery);
	}
}
