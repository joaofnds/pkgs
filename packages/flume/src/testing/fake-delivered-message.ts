import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";
import { DeliveredMessage, DeliveryRoute, Hold } from "../ports/consumer";
import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { pendingUntil } from "./pending-until";

export interface DeliverySession {
	isCurrent(): boolean;
	settle(outcome: "acked" | "parked"): void;
	handBack(delayMs: number): void;
	extend(): void;
}

export interface DeliveryBinding extends DeliverySession {
	park(frame: Bytes): Promise<void>;
}

export interface FakeDelivery {
	readonly topic: Topic;
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;
	readonly storedAtServerMs: number;
	readonly route: DeliveryRoute;
	readonly instanceId?: string;
	readonly binding?: DeliveryBinding;
}

export class FakeDeliveredMessage implements DeliveredMessage {
	readonly topic: Topic;
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;
	readonly storedAtServerMs: number;
	readonly route: DeliveryRoute;
	readonly instanceId?: string;
	private readonly binding?: DeliveryBinding;
	acked = false;
	nacked = false;
	extensions = 0;
	fencedExtensions = 0;
	retryDelayMs?: number;
	parked?: Bytes;
	private ackError: unknown;
	private parkError: unknown;
	private parkAcknowledgementError: unknown;
	private losesParkAcknowledgements = false;
	private extensionError: unknown;
	private extensionRelease: Promise<void> = Promise.resolve();
	private parkRelease: Promise<void> = Promise.resolve();
	private claimedElsewhere = false;

	constructor(delivery: FakeDelivery) {
		this.topic = delivery.topic;
		this.id = delivery.id;
		this.body = delivery.body;
		this.deliveryCount = delivery.deliveryCount;
		this.storedAtServerMs = delivery.storedAtServerMs;
		this.route = delivery.route;
		this.instanceId = delivery.instanceId;
		this.binding = delivery.binding;
	}

	fence(): void {
		this.claimedElsewhere = true;
	}

	async park(frame: Bytes, signal: AbortSignal): Promise<Hold> {
		await this.parkRelease;

		if (this.fenced()) return "fenced";

		if (this.parkError !== undefined) throw this.parkError;

		await this.binding?.park(frame);

		if (this.parkAcknowledgementError !== undefined)
			throw this.parkAcknowledgementError;

		if (this.losesParkAcknowledgements) await acknowledgedUnheardUntil(signal);

		this.binding?.settle("parked");
		this.parked = frame;

		return "held";
	}

	holdExtensions(): () => void {
		const released = Promise.withResolvers<void>();

		this.extensionRelease = released.promise;

		return () => released.resolve();
	}

	holdParksUntil(released: Promise<void>): void {
		this.parkRelease = released;
	}

	failExtensionsWith(error: unknown): void {
		this.extensionError = error;
	}

	failParkWith(error: unknown): void {
		this.parkError = error;
	}

	failParkAcknowledgementWith(error: unknown): void {
		this.parkAcknowledgementError = error;
	}

	loseParkAcknowledgements(): void {
		this.losesParkAcknowledgements = true;
	}

	failAckWith(error: unknown): void {
		this.ackError = error;
	}

	async ack(): Promise<void> {
		if (this.ackError !== undefined) throw this.ackError;

		this.binding?.settle("acked");
		this.acked = true;
	}

	async nack(delayMs?: number): Promise<Hold> {
		if (this.fenced()) return "fenced";

		this.binding?.handBack(delayMs ?? 0);
		this.nacked = true;
		this.retryDelayMs = delayMs;

		return "held";
	}

	async extend(): Promise<Hold> {
		this.extensions += 1;

		await this.extensionRelease;

		if (this.fenced()) {
			this.fencedExtensions += 1;

			return "fenced";
		}

		if (this.extensionError !== undefined) throw this.extensionError;

		this.binding?.extend();

		return "held";
	}

	private fenced(): boolean {
		return this.claimedElsewhere || this.binding?.isCurrent() === false;
	}
}

async function acknowledgedUnheardUntil(signal: AbortSignal): Promise<void> {
	try {
		await pendingUntil(signal);
	} catch (cause) {
		throw new SettlementUnconfirmedError(cause);
	}
}
