import { SettlementUnconfirmedError } from "../ports/settlement-unconfirmed-error";
import { Injected } from "./injected";
import { InjectedError } from "./injected-error";
import { InjectedHold } from "./injected-hold";
import { pendingUntil } from "./pending-until";

export class SettlementFaults {
	readonly acks = new InjectedError();
	readonly handBacks = new InjectedError();
	readonly parks = new InjectedError();
	readonly parkHold = new InjectedHold();
	readonly parkAcknowledgements = new InjectedError();
	readonly lostParkAcknowledgements = new Injected<true>();

	async parkAcknowledged(signal: AbortSignal): Promise<void> {
		this.parkAcknowledgements.throwIfInjected();

		if (this.lostParkAcknowledgements.maybeValue()) await unheardUntil(signal);
	}
}

async function unheardUntil(signal: AbortSignal): Promise<void> {
	try {
		await pendingUntil(signal);
	} catch (cause) {
		throw new SettlementUnconfirmedError(cause);
	}
}
