import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";
import { DeliveredMessage, DeliveryRoute, Hold } from "../ports/consumer";
import { InjectedError } from "./injected-error";
import { InjectedHold } from "./injected-hold";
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
	private readonly ackErrors = new InjectedError();
	private readonly extensionErrors = new InjectedError();
	private readonly extensionHold = new InjectedHold();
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
		await this.faults.parkHold.untilReleased();

		if (this.fenced()) return "fenced";

		this.faults.parks.throwIfInjected();

		await this.binding?.park(frame);
		await this.faults.parkAcknowledged(signal);

		this.binding?.settle();
		this.parked = frame;

		return "held";
	}

	holdExtensions(): () => void {
		return this.extensionHold.inject();
	}

	failExtensionsWith(error: unknown): () => void {
		return this.extensionErrors.inject(error);
	}

	failAcksWith(error: unknown): () => void {
		return this.ackErrors.inject(error);
	}

	async ack(): Promise<void> {
		this.ackErrors.throwIfInjected();
		this.faults.acks.throwIfInjected();

		this.binding?.settle();
		this.acked = true;
	}

	async nack(delayMs: number): Promise<Hold> {
		this.faults.handBacks.throwIfInjected();

		if (this.fenced()) return "fenced";

		this.binding?.handBack(delayMs);
		this.nacked = true;
		this.retryDelayMs = delayMs;

		return "held";
	}

	async extend(): Promise<Hold> {
		this.extensions += 1;

		await this.extensionHold.untilReleased();

		if (this.fenced()) {
			this.fencedExtensions += 1;
			return "fenced";
		}

		this.extensionErrors.throwIfInjected();
		this.binding?.extend();

		return "held";
	}

	private fenced(): boolean {
		return this.claimedElsewhere || this.binding?.isCurrent() === false;
	}
}
