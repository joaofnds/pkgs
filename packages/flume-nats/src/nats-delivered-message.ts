import {
	Bytes,
	DeliveredMessage,
	InvalidDeliveryError,
	Topic,
	validateTopicFrame,
} from "@joaofnds/flume";
import { JsMsg } from "@nats-io/jetstream";

export class NatsDeliveredMessage implements DeliveredMessage {
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;

	constructor(
		private readonly msg: JsMsg,
		readonly topic: Topic,
		readonly instanceId?: string,
	) {
		validateTopicFrame(topic, msg.data);
		const sequence = msg.seq;
		if (!Number.isSafeInteger(sequence) || sequence < 1) {
			throw new InvalidDeliveryError("sequence", "a positive safe integer");
		}
		// The sequence identifies this record within its JetStream stream.
		this.id = String(sequence);
		this.body = msg.data;
		// deliveryCount is 1 on the first delivery, broker-tracked on every redelivery.
		this.deliveryCount = msg.info.deliveryCount;
	}

	async ack(): Promise<void> {
		this.msg.ack();
	}

	async nack(): Promise<void> {
		await this.msg.nak();
	}
}
