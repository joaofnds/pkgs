import { SubscriptionAddress } from "../domain/subscription-address";
import { TopologyEntryAddress } from "../ports/topology-store";

export interface EntrySource {
	readonly topic: string;
	readonly namespace?: string;
	readonly subscription?: string;
}

export type SubscriptionSource = Required<EntrySource>;

export function sourceOf(address: TopologyEntryAddress): EntrySource {
	if (address.kind === "topic") return { topic: address.topic.name };

	return subscriptionSource(address.subscription);
}

export function subscriptionSource({
	topic,
	namespace,
	name,
}: SubscriptionAddress): SubscriptionSource {
	return { topic: topic.name, namespace, subscription: name };
}
