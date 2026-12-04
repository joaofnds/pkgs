import {
	ConsumerLifetime,
	DeliveredMessage,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume";
import { RedisConnection, RedisReadingConnection } from "./redis-connection";
import { RedisDeliveredMessage } from "./redis-delivered-message";
import { groupName, topicStreamKey } from "./redis-keys";

export const READ_BLOCK_MS = 5_000;
export const COMPETING_CONSUMER = "competing";

export class RedisCompetingConsumer implements PreparedConsumer {
	private readonly owner = new ConsumerLifetime("starting");
	readonly lifetime = this.owner.observation;
	private readonly stream: string;
	private readonly group: string;
	private readonly inFlight = new Set<Promise<void>>();
	private reading?: Promise<void>;
	private stopping = false;

	constructor(
		private readonly sub: Subscription,
		private readonly deliver: (msg: DeliveredMessage) => Promise<void>,
		private readonly reader: RedisReadingConnection,
		private readonly control: RedisConnection,
	) {
		this.stream = topicStreamKey(sub.topic);
		this.group = groupName(sub);
	}

	async activate(): Promise<void> {
		await this.reader.connect();

		this.owner.resume();
		this.reading = this.read();
	}

	async stop(): Promise<void> {
		this.stopping = true;
		if (this.reader.isOpen) this.reader.destroy();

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
				await this.readBatch(free);
			} catch (cause) {
				this.end(cause);
			}
		}
	}

	private end(cause: unknown): void {
		if (this.stopping) return;

		this.stopping = true;
		if (this.reader.isOpen) this.reader.destroy();
		this.owner.fail("failed", cause);
	}

	private async readBatch(free: number): Promise<void> {
		const reply = await this.reader.xReadGroup(
			this.group,
			COMPETING_CONSUMER,
			{ key: this.stream, id: ">" },
			{ COUNT: free, BLOCK: READ_BLOCK_MS },
		);

		for (const { messages } of reply ?? [])
			for (const { id, message } of messages)
				this.dispatch(
					RedisDeliveredMessage.read({
						topic: this.sub.topic,
						id: id.toString(),
						fields: message,
						acknowledge: (entryId) => this.acknowledge(entryId),
					}),
				);
	}

	private dispatch(msg: RedisDeliveredMessage): void {
		const delivery = this.deliver(msg)
			.catch((cause) => this.end(cause))
			.finally(() => this.inFlight.delete(delivery));
		this.inFlight.add(delivery);
	}

	private async acknowledge(id: string): Promise<void> {
		await this.control.xAck(this.stream, this.group, id);
	}
}
