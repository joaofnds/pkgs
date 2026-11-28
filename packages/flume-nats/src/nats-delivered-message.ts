import {
	Bytes,
	DeliveredMessage,
	InvalidDeliveryError,
	SettlementUnconfirmedError,
	Topic,
	validateTopicFrame,
} from "@joaofnds/flume";
import { JsMsg } from "@nats-io/jetstream";

export interface Settlement {
	park(destination: Topic, frame: Bytes): Promise<void>;
	ack(): Promise<boolean>;
	nack(): Promise<void>;
}
export type SettlementFor = (msg: JsMsg, revoked: AbortSignal) => Settlement;

export class NatsDeliveredMessage implements DeliveredMessage {
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;
	private confirmation?: Promise<void>;
	private negative?: Promise<void>;

	constructor(
		msg: JsMsg,
		readonly topic: Topic,
		readonly instanceId: string | undefined,
		private readonly settlement: Settlement,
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

	park(destination: Topic, frame: Bytes): Promise<void> {
		return this.settlement.park(destination, frame);
	}

	ack(): Promise<void> {
		this.confirmation ??= this.confirm();
		return this.confirmation;
	}

	private async confirm(): Promise<void> {
		let confirmed: boolean;
		try {
			confirmed = await this.settlement.ack();
		} catch (cause) {
			throw new SettlementUnconfirmedError(cause);
		}
		if (!confirmed) throw new SettlementUnconfirmedError();
	}

	nack(): Promise<void> {
		this.negative ??= this.negativeAck();
		return this.negative;
	}

	private async negativeAck(): Promise<void> {
		try {
			await this.settlement.nack();
		} catch (cause) {
			throw new SettlementUnconfirmedError(cause);
		}
	}
}
