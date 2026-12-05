import { JetStreamDelivery } from "../nats-delivered-message";

export class SpyJetStreamDelivery implements JetStreamDelivery {
	readonly seq = 7;
	readonly data = new Uint8Array([1]);
	readonly info = { deliveryCount: 1 };
	readonly timestampNanos = 1_700_000_000_000_000_000n;
	workings = 0;
	readonly naks: (number | undefined)[] = [];
	acks = 0;
	confirms = true;

	working(): void {
		this.workings += 1;
	}

	nak(millis?: number): void {
		this.naks.push(millis);
	}

	async ackAck(): Promise<boolean> {
		this.acks += 1;
		return this.confirms;
	}
}
