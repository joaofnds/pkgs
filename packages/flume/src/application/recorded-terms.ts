import { InvalidRecordEntryError } from "../domain/invalid-record-entry-error";
import { TopologyEntry } from "../domain/topology-entry";
import { BrokerResource, PositionResource } from "../ports/topology-store";
import { SubscriptionTerms } from "./recorded-settings";

type InspectedResource = BrokerResource | PositionResource;

/** The terms a subscription runs under: the lease its position holds, else the recorded one, and the recorded attempts. */
export function recordedTerms(
	resource: InspectedResource,
	recorded: TopologyEntry | undefined,
): SubscriptionTerms | undefined {
	if (recorded === undefined || !("maxAttempts" in recorded.settings))
		return undefined;

	const { leaseMs, maxAttempts } = recorded.settings;

	return {
		leaseMs: "leaseMs" in resource ? resource.leaseMs : leaseMs,
		maxAttempts,
	};
}

export function requireRecordedTerms(
	resource: PositionResource,
	recorded: TopologyEntry,
): SubscriptionTerms {
	const terms = recordedTerms(resource, recorded);
	if (terms === undefined) throw new InvalidRecordEntryError("settings");

	return terms;
}
