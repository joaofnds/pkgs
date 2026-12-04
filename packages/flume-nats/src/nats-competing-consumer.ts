import {
	ConsumerLifetime,
	DeliveredMessage,
	FlumeInstance,
	PreparedConsumer,
	reconnectDelayMs,
	Subscription,
} from "@joaofnds/flume";
import { Consumer, ConsumerMessages } from "@nats-io/jetstream";
import { NatsConnectionState } from "./nats-connection-state";
import { NatsDeliveredMessage } from "./nats-delivered-message";
import { pullSubject } from "./nats-names";
import { isUnansweredPull } from "./unanswered-pull";

export const MAX_PULL_EXPIRY_MS = 5_000;

export function pullExpiryMs(leaseMs: number): number {
	return Math.min(MAX_PULL_EXPIRY_MS, Math.floor(leaseMs / 6));
}

export class NatsCompetingConsumer implements PreparedConsumer {
	private readonly owner = new ConsumerLifetime("starting");
	readonly lifetime = this.owner.observation;
	private readonly inFlight = new Set<Promise<void>>();
	private readonly stopped = Promise.withResolvers<void>();
	private pull?: ConsumerMessages;
	private reading?: Promise<void>;
	private stopping = false;
	private unwatch: (() => void)[] = [];

	constructor(
		private readonly sub: Subscription,
		private readonly deliver: (msg: DeliveredMessage) => Promise<void>,
		private readonly consumer: Consumer,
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
		let unanswered = 0;
		while (!this.stopping) {
			const free = this.sub.slots - this.inFlight.size;
			if (free === 0) {
				await Promise.race(this.inFlight);
				continue;
			}

			try {
				await this.fetch(free);
				unanswered = 0;
				this.progressed();
			} catch (cause) {
				if (isUnansweredPull(cause)) {
					this.owner.stall();
					await this.pause(
						reconnectDelayMs(this.instance.random, unanswered++),
					);
				} else {
					this.end(cause);
				}
			}
		}
	}

	private progressed(): void {
		if (this.connection.connected) this.owner.resume();
	}

	private async pause(delayMs: number): Promise<void> {
		const woken = Promise.withResolvers<void>();
		const cancel = this.instance.clock.after(delayMs, woken.resolve);
		try {
			await Promise.race([woken.promise, this.stopped.promise]);
		} finally {
			cancel();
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

	private async fetch(free: number): Promise<void> {
		this.pull = await this.consumer.fetch({
			max_messages: free,
			expires: pullExpiryMs(this.sub.leaseMs),
		});
		if (this.stopping) this.pull.stop();

		for await (const msg of this.pull) {
			this.progressed();
			this.dispatch(new NatsDeliveredMessage(this.sub.topic, msg));
		}
	}

	private dispatch(msg: NatsDeliveredMessage): void {
		const delivery = this.deliver(msg)
			.catch((cause) => this.end(cause))
			.finally(() => this.inFlight.delete(delivery));
		this.inFlight.add(delivery);
	}
}
