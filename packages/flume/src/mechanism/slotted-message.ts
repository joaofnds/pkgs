import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";
import { DeliveredMessage, DeliveryRoute, Hold } from "../ports/consumer";

export class SlottedMessage implements DeliveredMessage {
	readonly topic: Topic;
	readonly route: DeliveryRoute;
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;
	readonly storedAtServerMs: number;
	readonly instanceId?: string;
	readonly invalidFrame?: DeliveredMessage["invalidFrame"];

	constructor(
		private readonly message: DeliveredMessage,
		private readonly acknowledging: () => void,
	) {
		this.topic = message.topic;
		this.route = message.route;
		this.id = message.id;
		this.body = message.body;
		this.deliveryCount = message.deliveryCount;
		this.storedAtServerMs = message.storedAtServerMs;
		this.instanceId = message.instanceId;
		this.invalidFrame = message.invalidFrame;
	}

	ack(): Promise<void> {
		this.acknowledging();

		return this.message.ack();
	}

	nack(delayMs?: number): Promise<Hold> {
		return this.message.nack(delayMs);
	}

	extend(): Promise<Hold> {
		return this.message.extend();
	}

	park(frame: Bytes, signal: AbortSignal): Promise<Hold> {
		return this.message.park(frame, signal);
	}
}
