import { SubscriptionAddress } from "../domain/subscription-address";
import { TopologyDriftObservation } from "../ports/probe";
import { TopologyEntryAddress } from "../ports/topology-store";

export type EntrySource = Pick<
	TopologyDriftObservation,
	"topic" | "namespace" | "subscription"
>;

export function sourceOf(address: TopologyEntryAddress): EntrySource {
	if (address.kind === "topic") return { topic: address.topic.name };

	return subscriptionSource(address.subscription);
}

export function subscriptionSource({
	topic,
	namespace,
	name,
}: SubscriptionAddress): Required<EntrySource> {
	return { topic: topic.name, namespace, subscription: name };
}
