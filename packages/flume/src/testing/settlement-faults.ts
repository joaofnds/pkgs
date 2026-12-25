import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { pendingUntil } from "./pending-until";

export class SettlementFaults {
	private ackError: unknown;
	private handBackError: unknown;
	private parkError: unknown;
	private parkAcknowledgementError: unknown;
	private losesParkAcknowledgements = false;
	private parkRelease: Promise<void> = Promise.resolve();

	failAcksWith(error: unknown): void {
		this.ackError = error;
	}

	restoreAcks(): void {
		this.ackError = undefined;
	}

	failHandBacksWith(error: unknown): void {
		this.handBackError = error;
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

	copy(): SettlementFaults {
		const copy = new SettlementFaults();

		copy.ackError = this.ackError;
		copy.handBackError = this.handBackError;
		copy.parkError = this.parkError;
		copy.parkAcknowledgementError = this.parkAcknowledgementError;
		copy.losesParkAcknowledgements = this.losesParkAcknowledgements;
		copy.parkRelease = this.parkRelease;

		return copy;
	}

	throwIfAckFails(): void {
		if (this.ackError !== undefined) throw this.ackError;
	}

	throwIfHandBackFails(): void {
		if (this.handBackError !== undefined) throw this.handBackError;
	}

	throwIfParkFails(): void {
		if (this.parkError !== undefined) throw this.parkError;
	}

	parksReleased(): Promise<void> {
		return this.parkRelease;
	}

	async parkAcknowledged(signal: AbortSignal): Promise<void> {
		if (this.parkAcknowledgementError !== undefined) {
			throw this.parkAcknowledgementError;
		}

		if (this.losesParkAcknowledgements) await unheardUntil(signal);
	}
}

async function unheardUntil(signal: AbortSignal): Promise<void> {
	try {
		await pendingUntil(signal);
	} catch (cause) {
		throw new SettlementUnconfirmedError(cause);
	}
}
