import {
	ConsumerFailureReason,
	ConsumerLifetime,
	DeliveredMessage,
	extensionIntervalMs,
	FlumeInstance,
	PreparedConsumer,
	reconnectDelayMs,
	Subscription,
	SubscriptionLease,
	TopologyLostError,
} from "@joaofnds/flume";
import { ConsumerNotification } from "@nats-io/jetstream";
import { DeliveryLease, PullStart } from "./delivery-lease";
import { NatsConnectionState } from "./nats-connection-state";
import {
	JetStreamDelivery,
	NatsDeliveredMessage,
	Parking,
	ParkingPublisher,
} from "./nats-delivered-message";
import { pullSubject } from "./nats-names";
import {
	classifyPullError,
	PullEnding,
	reportsMissingResource,
} from "./pull-failure";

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
}

interface PullFailure {
	readonly cause: unknown;
	readonly ending: PullEnding;
}

type PullOutcome = "completed" | PullFailure;

export class NatsCompetingConsumer implements PreparedConsumer {
	private readonly owner = new ConsumerLifetime("starting");
	readonly lifetime = this.owner.observation;
	private readonly inFlight = new Set<Promise<void>>();
	private readonly stopped = Promise.withResolvers<void>();
	private pull?: Pull;
	private reading?: Promise<void>;
	private stopping = false;
	private unwatch: (() => void)[] = [];

	constructor(
		private readonly sub: Subscription,
		private readonly lease: SubscriptionLease,
		private readonly deliver: (msg: DeliveredMessage) => Promise<void>,
		private readonly consumer: PullSource,
		private readonly connection: NatsConnectionState,
		private readonly instance: FlumeInstance,
		private readonly flush: () => Promise<void>,
		private readonly parking: Parking,
	) {}

	async activate(): Promise<void> {
		const subject = pullSubject(this.sub);
		this.unwatch = [
			this.connection.onDisconnect(() => this.owner.stall()),
			this.connection.onPublishDenied((denial) => {
				if (denial.subject === subject) this.end("failed", denial);
			}),
		];
		this.owner.resume();
		this.reading = this.read();
	}

	async stop(): Promise<void> {
		this.halt();

		await this.reading;
		await this.dropPullOnServer();
		await Promise.all(this.inFlight);
		this.owner.stop();
	}

	private async dropPullOnServer(): Promise<void> {
		if (!this.connection.connected) return;

		await this.flush().catch(() => {});
	}

	private async read(): Promise<void> {
		let failedPulls = 0;
		while (!this.stopping) {
			const free = this.sub.slots - this.inFlight.size;
			if (free === 0) {
				await Promise.race(this.inFlight);
				continue;
			}

			const outcome = await this.pullOnce(free);
			if (outcome === "completed") {
				failedPulls = 0;
				this.progressed();
			} else if (outcome.ending === "lost") {
				this.end("lost", new TopologyLostError(outcome.cause));
			} else if (outcome.ending === "failed") {
				this.end("failed", outcome.cause);
			} else {
				this.owner.stall();
				await this.pause(reconnectDelayMs(this.instance.random, failedPulls++));
			}
		}
	}

	private progressed(): void {
		if (this.connection.connected) this.owner.resume();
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

	private async pullOnce(free: number): Promise<PullOutcome> {
		let missingResource = Promise.resolve(false);
		const start: PullStart = {
			sentAtMs: this.instance.clock.monotonicNow(),
			drops: this.connection.drops,
		};
		try {
			const pull = await this.consumer.fetch({
				max_messages: free,
				expires: pullExpiryMs(this.lease.leaseMs),
			});
			this.pull = pull;
			missingResource = reportsMissingResource(pull.status());
			if (this.stopping) pull.stop();

			for await (const msg of pull) {
				this.progressed();
				this.dispatch(
					new NatsDeliveredMessage(
						this.sub.topic,
						msg,
						this.deliveryLease(start),
						{ origin: this.parking.origin, publisher: this.endingOnLoss },
					),
				);
			}
			return "completed";
		} catch (cause) {
			if (await missingResource) return { cause, ending: "lost" };

			return { cause, ending: classifyPullError(cause) };
		}
	}

	private readonly endingOnLoss: ParkingPublisher = {
		publish: async (destination, frame, messageId) => {
			try {
				await this.parking.publisher.publish(destination, frame, messageId);
			} catch (cause) {
				if (cause instanceof TopologyLostError) this.end("lost", cause);
				throw cause;
			}
		},
	};

	private deliveryLease(pull: PullStart): DeliveryLease {
		return new DeliveryLease({
			pull,
			leaseMs: this.lease.leaseMs,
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
