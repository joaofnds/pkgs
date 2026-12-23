import {
	Bytes,
	DeliveredMessage,
	DeliveryRoute,
	Hold,
	Topic,
} from "@joaofnds/flume";

export class RelabelledMessage implements DeliveredMessage {
	readonly topic: Topic;
	readonly route: DeliveryRoute;
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;
	readonly storedAtServerMs: number;

	constructor(
		private readonly inner: DeliveredMessage,
		readonly instanceId: string,
	) {
		this.topic = inner.topic;
		this.route = inner.route;
		this.id = inner.id;
		this.body = inner.body;
		this.deliveryCount = inner.deliveryCount;
		this.storedAtServerMs = inner.storedAtServerMs;
	}

	park(frame: Bytes, signal: AbortSignal): Promise<Hold> {
		return this.inner.park(frame, signal);
	}

	ack(): Promise<void> {
		return this.inner.ack();
	}

	nack(delayMs?: number): Promise<Hold> {
		return this.inner.nack(delayMs);
	}

	extend(): Promise<Hold> {
		return this.inner.extend();
	}
}
