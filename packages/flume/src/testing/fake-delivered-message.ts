import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";
import { DeliveredMessage } from "../ports/consumer";
import { PublishOutcomeError } from "../ports/publish-outcome-error";
import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { PublishedMessage } from "./published-message";

interface DeliveryBinding {
	isCurrent(): boolean;
	publish(destination: Topic, frame: Bytes): Promise<void>;
}

export class FakeDeliveredMessage implements DeliveredMessage {
	acked = false;
	nacked = false;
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

	async park(destination: Topic, frame: Bytes): Promise<void> {
		if (this.binding && !this.binding.isCurrent())
			throw new PublishOutcomeError(
				"refused",
				new Error("delivery registration ended"),
			);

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
	}

	async nack(delayMs?: number): Promise<void> {
		this.requireCurrent();
		this.nacked = true;
		this.retryDelayMs = delayMs;
	}

	private requireCurrent(): void {
		if (this.binding && !this.binding.isCurrent())
			throw new SettlementUnconfirmedError();
	}
}
