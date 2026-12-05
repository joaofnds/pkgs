import { ParkingAddress } from "../domain/parking-address";
import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";
import { DeliveredMessage } from "../ports/consumer";
import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { PublishedMessage } from "./published-message";

export interface DeliverySession {
	isCurrent(): boolean;
	settle(outcome: "acked" | "nacked"): void;
	extend(): void;
}

export interface DeliveryBinding extends DeliverySession {
	publish(destination: ParkingAddress, frame: Bytes): Promise<void>;
}

export class FakeDeliveredMessage implements DeliveredMessage {
	acked = false;
	nacked = false;
	extensions = 0;
	retryDelayMs?: number;
	parked?: PublishedMessage;
	private ackError: unknown;

	constructor(
		readonly topic: Topic,
		readonly id: string,
		readonly body: Bytes,
		readonly deliveryCount: number,
		readonly instanceId?: string,
		private readonly binding?: DeliveryBinding,
	) {}

	async park(destination: ParkingAddress, frame: Bytes): Promise<void> {
		this.requireCurrent();
		await this.binding?.publish(destination, frame);
		this.parked = new PublishedMessage(destination, frame);
	}

	failAckWith(error: unknown): void {
		this.ackError = error;
	}

	async ack(): Promise<void> {
		this.requireCurrent();
		if (this.ackError !== undefined) {
			throw this.ackError;
		}
		this.acked = true;
		this.binding?.settle("acked");
	}

	async nack(delayMs?: number): Promise<void> {
		this.requireCurrent();
		this.nacked = true;
		this.retryDelayMs = delayMs;
		this.binding?.settle("nacked");
	}

	async extend(): Promise<void> {
		this.extensions += 1;
		this.binding?.extend();
	}

	private requireCurrent(): void {
		if (this.binding && !this.binding.isCurrent())
			throw new SettlementUnconfirmedError();
	}
}
