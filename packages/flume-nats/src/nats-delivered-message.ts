import {
	Bytes,
	DeliveredMessage,
	Hold,
	SettlementUnconfirmedError,
	Topic,
} from "@joaofnds/flume";
import { DeliveryLease } from "./delivery-lease";
import { SettlementNotBuiltError } from "./settlement-not-built-error";

/** The part of a JetStream message a holder reads and settles. */
export interface JetStreamDelivery {
	readonly seq: number;
	readonly data: Uint8Array;
	readonly info: { readonly deliveryCount: number };
	working(): void;
	nak(millis?: number): void;
	ackAck(): Promise<boolean>;
}

export class NatsDeliveredMessage implements DeliveredMessage {
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;

	constructor(
		readonly topic: Topic,
		private readonly msg: JetStreamDelivery,
		private readonly lease: DeliveryLease,
	) {
		this.id = String(msg.seq);
		this.body = msg.data;
		this.deliveryCount = msg.info.deliveryCount;
	}

	async ack(): Promise<void> {
		if (!(await this.msg.ackAck())) throw new SettlementUnconfirmedError();
	}

	async extend(): Promise<Hold> {
		if (this.lease.fenced()) return "fenced";

		await this.lease.renew(() => this.msg.working());
		return "held";
	}

	async nack(delayMs?: number): Promise<Hold> {
		if (this.lease.fenced()) return "fenced";

		this.msg.nak(delayMs);
		return "held";
	}

	async park(): Promise<Hold> {
		throw new SettlementNotBuiltError("park");
	}
}
