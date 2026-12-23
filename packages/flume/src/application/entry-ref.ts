import { SubscriptionAddress } from "../domain/subscription-address";
import { SubscriptionEntry } from "../domain/subscription-entry";
import { Topic } from "../domain/topic";
import { TopicEntry } from "../domain/topic-entry";
import { TopologyEntry } from "../domain/topology-entry";
import { Bytes } from "../ports/codec";
import { TopologyEntryAddress } from "../ports/topology-store";

/** Where the record holds an entry, and how to read what it holds there. */
export interface EntryRef<E extends TopologyEntry> {
	readonly address: TopologyEntryAddress;
	readonly decode: (bytes: Bytes) => E;
}

export function topicEntry(topic: Topic): EntryRef<TopicEntry> {
	return { address: { kind: "topic", topic }, decode: TopicEntry.decode };
}

export function subscriptionEntry(
	subscription: SubscriptionAddress,
): EntryRef<SubscriptionEntry> {
	return {
		address: { kind: "subscription", subscription },
		decode: SubscriptionEntry.decode,
	};
}
