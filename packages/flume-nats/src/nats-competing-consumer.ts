import {
	ConsumerLifetime,
	DeliveredMessage,
	FlumeInstance,
	PreparedConsumer,
	reconnectDelayMs,
	Subscription,
} from "@joaofnds/flume";
import { ConsumerNotification, JsMsg } from "@nats-io/jetstream";
import { NatsConnectionState } from "./nats-connection-state";
import { NatsDeliveredMessage } from "./nats-delivered-message";
import { pullSubject } from "./nats-names";
import { isPermanentPullError, reportsMissingResource } from "./pull-failure";

export const MAX_PULL_EXPIRY_MS = 5_000;

export function pullExpiryMs(leaseMs: number): number {
	return Math.min(MAX_PULL_EXPIRY_MS, Math.floor(leaseMs / 6));
}

export interface Pull extends AsyncIterable<JsMsg> {
	status(): AsyncIterable<ConsumerNotification>;
	stop(): void;
}

export interface PullSource {
	fetch(options: { max_messages: number; expires: number }): Promise<Pull>;
}

interface PullFailure {
	readonly cause: unknown;
	readonly permanent: boolean;
}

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
		private readonly deliver: (msg: DeliveredMessage) => Promise<void>,
		private readonly consumer: PullSource,
		private readonly connection: NatsConnectionState,
		private readonly instance: FlumeInstance,
	) {}

	async activate(): Promise<void> {
		const subject = pullSubject(this.sub);
		this.unwatch = [
			this.connection.onDisconnect(() => this.owner.stall()),
			this.connection.onPublishDenied((denial) => {
				if (denial.subject === subject) this.end(denial);
			}),
		];
		this.owner.resume();
		this.reading = this.read();
	}

	async stop(): Promise<void> {
		this.halt();

		await this.reading;
		await Promise.all(this.inFlight);
		this.owner.stop();
	}

	private async read(): Promise<void> {
		let failedPulls = 0;
		while (!this.stopping) {
			const free = this.sub.slots - this.inFlight.size;
			if (free === 0) {
				await Promise.race(this.inFlight);
				continue;
			}

			const failure = await this.fetch(free);
			if (!failure) {
				failedPulls = 0;
				this.progressed();
			} else if (failure.permanent) {
				this.end(failure.cause);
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

	private end(cause: unknown): void {
		if (this.stopping) return;

		this.halt();
		this.owner.fail("failed", cause);
	}

	/** Resolves with what ended the pull early, or undefined once it completed. */
	private async fetch(free: number): Promise<PullFailure | undefined> {
		let missingResource = Promise.resolve(false);
		try {
			const pull = await this.consumer.fetch({
				max_messages: free,
				expires: pullExpiryMs(this.sub.leaseMs),
			});
			this.pull = pull;
			missingResource = reportsMissingResource(pull.status());
			if (this.stopping) pull.stop();

			for await (const msg of pull) {
				this.progressed();
				this.dispatch(new NatsDeliveredMessage(this.sub.topic, msg));
			}
			return undefined;
		} catch (cause) {
			return {
				cause,
				permanent: isPermanentPullError(cause) || (await missingResource),
			};
		}
	}

	private dispatch(msg: NatsDeliveredMessage): void {
		const delivery = this.deliver(msg)
			.catch((cause) => this.end(cause))
			.finally(() => this.inFlight.delete(delivery));
		this.inFlight.add(delivery);
	}
}
