import { SubscriptionEntry } from "../domain/subscription-entry";
import { PositionResource } from "../ports/topology-store";
import { SubscriptionTerms } from "./recorded-settings";

/** The terms a subscription runs under: the lease its position holds, else the recorded one, and the recorded attempts. */
export function recordedTerms(
	position: PositionResource,
	{ settings: { leaseMs, maxAttempts } }: SubscriptionEntry,
): SubscriptionTerms {
	const enforcedMs = position.kind === "present" ? position.leaseMs : undefined;

	return { leaseMs: enforcedMs ?? leaseMs, maxAttempts };
}
