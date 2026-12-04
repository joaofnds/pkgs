import {
	ConsumerLifetime,
	DeliveredMessage,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume";
import { Consumer, ConsumerMessages } from "@nats-io/jetstream";
import { NatsDeliveredMessage } from "./nats-delivered-message";

export const MAX_PULL_EXPIRY_MS = 5_000;

export function pullExpiryMs(leaseMs: number): number {
	return Math.min(MAX_PULL_EXPIRY_MS, Math.floor(leaseMs / 6));
}

export class NatsCompetingConsumer implements PreparedConsumer {
	private readonly owner = new ConsumerLifetime("starting");
	readonly lifetime = this.owner.observation;
	private readonly inFlight = new Set<Promise<void>>();
	private pull?: ConsumerMessages;
	private reading?: Promise<void>;
	private stopping = false;

	constructor(
		private readonly sub: Subscription,
		private readonly deliver: (msg: DeliveredMessage) => Promise<void>,
		private readonly consumer: Consumer,
	) {}

	async activate(): Promise<void> {
		this.owner.resume();
		this.reading = this.read();
	}

	async stop(): Promise<void> {
		this.stopping = true;
		this.pull?.stop();

		await this.reading;
		await Promise.all(this.inFlight);
		this.owner.stop();
	}

	private async read(): Promise<void> {
		while (!this.stopping) {
			const free = this.sub.slots - this.inFlight.size;
			if (free === 0) {
				await Promise.race(this.inFlight);
				continue;
			}

			try {
				await this.fetch(free);
			} catch (cause) {
				this.end(cause);
			}
		}
	}

	private end(cause: unknown): void {
		if (this.stopping) return;

		this.stopping = true;
		this.pull?.stop();
		this.owner.fail("failed", cause);
	}

	private async fetch(free: number): Promise<void> {
		this.pull = await this.consumer.fetch({
			max_messages: free,
			expires: pullExpiryMs(this.sub.leaseMs),
		});
		if (this.stopping) this.pull.stop();

		for await (const msg of this.pull)
			this.dispatch(new NatsDeliveredMessage(this.sub.topic, msg));
	}

	private dispatch(msg: NatsDeliveredMessage): void {
		const delivery = this.deliver(msg)
			.catch((cause) => this.end(cause))
			.finally(() => this.inFlight.delete(delivery));
		this.inFlight.add(delivery);
	}
}
