import { FakeDeliveredMessage } from "./fake-delivered-message";

/** What a test makes of how a fake broker's deliveries settle, applied to each delivery as it is made. */
export class SettlementFaults {
	private ackError: unknown;
	private parkError: unknown;
	private parkAcknowledgementError: unknown;
	private losesParkAcknowledgements = false;
	private parkRelease?: Promise<void>;

	failAcksWith(error: unknown): void {
		this.ackError = error;
	}

	failParksWith(error: unknown): void {
		this.parkError = error;
	}

	failParkAcknowledgementsWith(error: unknown): void {
		this.parkAcknowledgementError = error;
	}

	loseParkAcknowledgements(): void {
		this.losesParkAcknowledgements = true;
	}

	holdParks(): () => void {
		const released = Promise.withResolvers<void>();

		this.parkRelease = released.promise;

		return () => released.resolve();
	}

	applyTo(delivered: FakeDeliveredMessage): void {
		if (this.ackError !== undefined) delivered.failAckWith(this.ackError);
		if (this.parkError !== undefined) delivered.failParkWith(this.parkError);
		if (this.parkRelease !== undefined)
			delivered.holdParksUntil(this.parkRelease);
		if (this.parkAcknowledgementError !== undefined)
			delivered.failParkAcknowledgementWith(this.parkAcknowledgementError);
		if (this.losesParkAcknowledgements) delivered.loseParkAcknowledgements();
	}
}
