import { ParkingAddress } from "../domain/parking-address";
import { Topic } from "../domain/topic";
import { untilAborted } from "../mechanism/until-aborted";
import { Bytes } from "../ports/codec";
import { DeliveredMessage, DeliveryRoute, Hold } from "../ports/consumer";
import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { PublishedMessage } from "./published-message";

export interface DeliverySession {
	isCurrent(): boolean;
	settle(outcome: "acked" | "parked"): void;
	handBack(delayMs: number): void;
	extend(): void;
}

export interface DeliveryBinding extends DeliverySession {
	publish(destination: ParkingAddress, frame: Bytes): Promise<void>;
}

export interface FakeDelivery {
	readonly topic: Topic;
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;
	readonly storedAtMs: number;
	readonly route: DeliveryRoute;
	readonly instanceId?: string;
	readonly binding?: DeliveryBinding;
}

export class FakeDeliveredMessage implements DeliveredMessage {
	readonly topic: Topic;
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;
	readonly storedAtMs: number;
	readonly route: DeliveryRoute;
	readonly instanceId?: string;
	private readonly binding?: DeliveryBinding;
	acked = false;
	nacked = false;
	extensions = 0;
	fencedExtensions = 0;
	retryDelayMs?: number;
	parked?: PublishedMessage;
	private ackError: unknown;
	private parkError: unknown;
	private parkAcknowledgementError: unknown;
	private losesParkAcknowledgements = false;
	private extensionError: unknown;
	private extensionReply: Promise<void> = Promise.resolve();
	private parkRelease: Promise<void> = Promise.resolve();
	private claimedElsewhere = false;

	constructor(delivery: FakeDelivery) {
		this.topic = delivery.topic;
		this.id = delivery.id;
		this.body = delivery.body;
		this.deliveryCount = delivery.deliveryCount;
		this.storedAtMs = delivery.storedAtMs;
		this.route = delivery.route;
		this.instanceId = delivery.instanceId;
		this.binding = delivery.binding;
	}

	fence(): void {
		this.claimedElsewhere = true;
	}

	async park(
		destination: ParkingAddress,
		frame: Bytes,
		signal: AbortSignal,
	): Promise<Hold> {
		if (this.fenced()) return "fenced";
		await this.parkRelease;
		if (this.parkError !== undefined) throw this.parkError;

		await this.binding?.publish(destination, frame);
		if (this.parkAcknowledgementError !== undefined)
			throw this.parkAcknowledgementError;
		if (this.losesParkAcknowledgements) await acknowledgedUnheardUntil(signal);

		this.binding?.settle("parked");
		this.parked = new PublishedMessage(destination, frame);
		return "held";
	}

	holdExtensionReplies(): () => void {
		const reply = Promise.withResolvers<void>();
		this.extensionReply = reply.promise;
		return () => reply.resolve();
	}

	/** Holds each park until `released` settles, the way a slow parking write keeps its delivery waiting. */
	holdParksUntil(released: Promise<void>): void {
		this.parkRelease = released;
	}

	failExtensionsWith(error: unknown): void {
		this.extensionError = error;
	}

	failParkWith(error: unknown): void {
		this.parkError = error;
	}

	/** Stores each park and then fails it with `error` before acknowledging the delivery, as a broker that parks in two steps does when the second fails. */
	failParkAcknowledgementWith(error: unknown): void {
		this.parkAcknowledgementError = error;
	}

	/** Stores each park and then acknowledges the delivery over and over, unconfirmed, until the park's signal aborts. */
	loseParkAcknowledgements(): void {
		this.losesParkAcknowledgements = true;
	}

	failAckWith(error: unknown): void {
		this.ackError = error;
	}

	async ack(): Promise<void> {
		if (this.ackError !== undefined) {
			throw this.ackError;
		}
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
		if (this.fenced()) {
			this.fencedExtensions += 1;
			return "fenced";
		}

		this.extensions += 1;
		await this.extensionReply;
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
		await untilAborted(Promise.withResolvers<void>().promise, signal);
	} catch (cause) {
		throw new SettlementUnconfirmedError(cause);
	}
}
