import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";
import { DeliveredMessage, DeliveryRoute, Hold } from "../ports/consumer";
import { SettlementFaults } from "./settlement-faults";

export interface DeliverySession {
	isCurrent(): boolean;
	settle(): void;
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
	readonly invalidFrame?: DeliveredMessage["invalidFrame"];
	readonly binding?: DeliveryBinding;
	readonly faults: SettlementFaults;
}

export class FakeDeliveredMessage implements DeliveredMessage {
	readonly topic: Topic;
	readonly id: string;
	readonly body: Bytes;
	readonly deliveryCount: number;
	readonly storedAtServerMs: number;
	readonly route: DeliveryRoute;
	readonly instanceId?: string;
	readonly invalidFrame?: DeliveredMessage["invalidFrame"];
	private readonly binding?: DeliveryBinding;
	acked = false;
	nacked = false;
	extensions = 0;
	fencedExtensions = 0;
	retryDelayMs?: number;
	parked?: Bytes;
	private readonly faults: SettlementFaults;
	private extensionError: unknown;
	private extensionRelease: Promise<void> = Promise.resolve();
	private claimedElsewhere = false;

	constructor(delivery: FakeDelivery) {
		this.topic = delivery.topic;
		this.id = delivery.id;
		this.body = delivery.body;
		this.deliveryCount = delivery.deliveryCount;
		this.storedAtServerMs = delivery.storedAtServerMs;
		this.route = delivery.route;
		this.instanceId = delivery.instanceId;
		this.invalidFrame = delivery.invalidFrame;
		this.binding = delivery.binding;
		this.faults = delivery.faults;
	}

	fence(): void {
		this.claimedElsewhere = true;
	}

	async park(frame: Bytes, signal: AbortSignal): Promise<Hold> {
		await this.faults.parksReleased();

		if (this.fenced()) return "fenced";

		this.faults.throwIfParkFails();

		await this.binding?.park(frame);
		await this.faults.parkAcknowledged(signal);

		this.binding?.settle();
		this.parked = frame;

		return "held";
	}

	holdExtensions(): () => void {
		const released = Promise.withResolvers<void>();

		this.extensionRelease = released.promise;

		return () => released.resolve();
	}

	failExtensionsWith(error: unknown): void {
		this.extensionError = error;
	}

	restoreAck(): void {
		this.faults.restoreAcks();
	}

	async ack(): Promise<void> {
		this.faults.throwIfAckFails();

		this.binding?.settle();
		this.acked = true;
	}

	async nack(delayMs?: number): Promise<Hold> {
		this.faults.throwIfHandBackFails();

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
