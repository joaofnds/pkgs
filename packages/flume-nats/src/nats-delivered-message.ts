import {
	Bytes,
	DeliveredMessage,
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

	async extend(): Promise<void> {
		this.msg.working();
	}

	async nack(): Promise<void> {
		throw new SettlementNotBuiltError("hand-back");
	}

	async park(): Promise<void> {
		throw new SettlementNotBuiltError("park");
	}
}
