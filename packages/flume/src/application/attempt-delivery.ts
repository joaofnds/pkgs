import { Subscription } from "../domain/subscription";
import { DeliveredMessage } from "../ports/consumer";
import { SubscriptionObservation } from "../ports/probe";
import { GoverningTerms } from "./governing-terms";

export interface AttemptDelivery {
	readonly sub: Subscription;
	readonly identity: SubscriptionObservation;
	readonly terms: GoverningTerms;
	readonly msg: DeliveredMessage;
	readonly lastCopy: () => DeliveredMessage;
	readonly signal: AbortSignal;
	readonly cutoff: AbortSignal;
	readonly dropped: () => void;
}
