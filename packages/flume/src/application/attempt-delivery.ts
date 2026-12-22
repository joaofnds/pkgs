import { Subscription } from "../domain/subscription";
import { DeliveredMessage } from "../ports/consumer";
import { GoverningTerms } from "./governing-terms";

export interface AttemptDelivery {
	readonly sub: Subscription;
	readonly terms: GoverningTerms;
	readonly msg: DeliveredMessage;
	/** The copy of `msg` the broker gave out last, `msg` itself until it gives out another. */
	readonly lastCopy: () => DeliveredMessage;
	readonly signal: AbortSignal;
	readonly cutoff: AbortSignal;
	readonly dropped: () => void;
}
