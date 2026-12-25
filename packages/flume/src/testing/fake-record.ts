import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";
import {
	EntryReplacement,
	StoredEntry,
	TopologyEntryAddress,
} from "../ports/topology-store";

export interface SubscriptionNames {
	readonly topic: string;
	readonly namespace: string;
	readonly name: string;
}

export class FakeRecord {
	private readonly entries = new Map<string, Bytes>();
	private readonly indexes = new Map<
		string,
		Map<string, SubscriptionAddress>
	>();
	private replacementsToLose = 0;

	read(address: TopologyEntryAddress): StoredEntry {
		const bytes = this.entries.get(entryKey(address));
		if (bytes === undefined) return { kind: "absent" };

		return { kind: "present", bytes };
	}

	create(address: TopologyEntryAddress, entry: Bytes): Bytes {
		if (address.kind === "subscription") this.index(address.subscription);

		const key = entryKey(address);
		const stored = this.entries.get(key);
		if (stored !== undefined) return stored;

		this.entries.set(key, entry);

		return entry;
	}

	replace(
		address: TopologyEntryAddress,
		{ current, next }: EntryReplacement,
	): boolean {
		if (this.replacementsToLose > 0) {
			this.replacementsToLose -= 1;

			return false;
		}

		const key = entryKey(address);
		const stored = this.entries.get(key);
		if (stored === undefined || !sameBytes(stored, current)) return false;

		this.entries.set(key, next);

		return true;
	}

	loseNextReplacement(): void {
		this.replacementsToLose += 1;
	}

	index(subscription: SubscriptionAddress): void {
		const topicKey = subscription.topic.name;
		const index = this.indexes.get(topicKey);
		if (index === undefined) {
			this.indexes.set(topicKey, new Map([[subscription.key(), subscription]]));
		} else {
			index.set(subscription.key(), subscription);
		}
	}

	indexed(topic: Topic): readonly SubscriptionAddress[] {
		const index = this.indexes.get(topic.name);
		if (index === undefined) return [];

		return Array.from(index.values());
	}

	topicEntry(topic: string): unknown {
		return this.decoded(topicEntryKey(topic));
	}

	subscriptionEntry(names: SubscriptionNames): unknown {
		return this.decoded(subscriptionEntryKey(names));
	}

	private decoded(key: string): unknown {
		const bytes = this.entries.get(key);
		if (bytes === undefined) return undefined;

		return JSON.parse(new TextDecoder().decode(bytes));
	}
}

function entryKey(address: TopologyEntryAddress): string {
	if (address.kind === "topic") return topicEntryKey(address.topic.name);

	const { topic, namespace, name } = address.subscription;

	return subscriptionEntryKey({ topic: topic.name, namespace, name });
}

function topicEntryKey(topic: string): string {
	return JSON.stringify(["topic", topic]);
}

function subscriptionEntryKey({
	topic,
	namespace,
	name,
}: SubscriptionNames): string {
	return JSON.stringify(["subscription", topic, namespace, name]);
}

function sameBytes(a: Bytes, b: Bytes): boolean {
	return a.length === b.length && a.every((byte, index) => byte === b[index]);
}
