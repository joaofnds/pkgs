import {
	Bytes,
	DeliveredMessage,
	Hold,
	SettlementUnconfirmedError,
	Topic,
} from "@joaofnds/flume";
import { JsMsg } from "@nats-io/jetstream";
import { SettlementNotBuiltError } from "./settlement-not-built-error";

export class NatsDeliveredMessage implements DeliveredMessage {
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;

	constructor(
		readonly topic: Topic,
		private readonly msg: JsMsg,
	) {
		this.id = String(msg.seq);
		this.body = msg.data;
		this.deliveryCount = msg.info.deliveryCount;
	}

	async ack(): Promise<void> {
		if (!(await this.msg.ackAck())) throw new SettlementUnconfirmedError();
	}

	async extend(): Promise<Hold> {
		this.msg.working();
		return "held";
	}

	async nack(delayMs?: number): Promise<Hold> {
		this.msg.nak(delayMs);
		return "held";
	}

	async park(): Promise<Hold> {
		throw new SettlementNotBuiltError("park");
	}
}
