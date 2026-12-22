import { JetStreamDelivery } from "../nats-delivered-message";

/** Records each settlement sent for the delivery, each answered as `answer` says, confirmed at once by default. */
export class SpyJetStreamDelivery implements JetStreamDelivery {
	readonly seq = 7;
	readonly data = new Uint8Array([1]);
	readonly info = { deliveryCount: 1 };
	readonly timestampNanos = 1_700_000_000_123_456_789n;
	extensions = 0;
	readonly handBacks: (number | undefined)[] = [];
	acknowledgements = 0;
	answer: () => Promise<void> = async () => {};

	extend(): Promise<void> {
		this.extensions += 1;
		return this.answer();
	}

	handBack(delayMs?: number): Promise<void> {
		this.handBacks.push(delayMs);
		return this.answer();
	}

	acknowledge(): Promise<void> {
		this.acknowledgements += 1;
		return this.answer();
	}
}
