import { Bytes, DeliveredMessage, Topic } from "@joaofnds/flume";

export class RedisDeliveredMessage implements DeliveredMessage {
	private settlement?: Promise<void>;

	constructor(
		readonly topic: Topic,
		readonly id: string,
		readonly body: Bytes,
		readonly deliveryCount: number,
		private readonly acker: () => Promise<void>,
		readonly park: (destination: Topic, frame: Bytes) => Promise<void>,
		readonly instanceId?: string,
	) {}

	ack(): Promise<void> {
		this.settlement ??= this.acker();
		return this.settlement;
	}

	async nack(): Promise<void> {
		// No-op: entry stays in the PEL; the reclaim loop redelivers it after minIdleTime.
	}
}
