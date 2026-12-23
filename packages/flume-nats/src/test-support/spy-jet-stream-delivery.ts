import { JetStreamDelivery } from "../nats-delivered-message";

export class SpyJetStreamDelivery implements JetStreamDelivery {
	readonly seq = 7;
	readonly data = new Uint8Array([1]);
	readonly info = { deliveryCount: 1 };
	readonly timestampNanos = 1_700_000_000_123_456_789n;
	extensions = 0;
	readonly handBacks: (number | undefined)[] = [];
	acknowledgements = 0;
	private answer: () => Promise<void> = async () => {};

	answerWith(answer: () => Promise<void>): void {
		this.answer = answer;
	}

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
