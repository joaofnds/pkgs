import { Subscription } from "../domain/subscription";
import { SubscriptionAddress } from "../domain/subscription-address";
import { SubscriptionStart } from "../domain/subscription-start";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { Bytes } from "./codec";
import { LostResources } from "./retention-sweep";

export interface EntryReplacement {
	readonly current: Bytes;
	readonly next: Bytes;
}

export type TopologyEntryAddress =
	| { readonly kind: "topic"; readonly topic: Topic }
	| {
			readonly kind: "subscription";
			readonly subscription: SubscriptionAddress;
	  };

export type StoredEntry =
	| { readonly kind: "absent" }
	| { readonly kind: "present"; readonly bytes: Bytes };

export type SettingValue = string | number;

export interface BrokerSetting {
	readonly field: string;
	readonly declared: SettingValue;
	readonly actual: SettingValue;
}

export type BrokerResource =
	| { readonly kind: "absent" }
	| { readonly kind: "present"; readonly settings: readonly BrokerSetting[] };

export type PositionResource =
	| {
			readonly kind: "absent";
			/** `messages` when the topic stream, the position or its redrive route is gone, and `parking` when its parking is. */
			readonly lost: LostResources;
	  }
	| { readonly kind: "present"; readonly settings: readonly BrokerSetting[] }
	| {
			readonly kind: "present";
			readonly settings: readonly BrokerSetting[];
			/** The lease the broker enforces on the position's deliveries. */
			readonly leaseMs: number;
	  };

/**
 * Each method that writes rejects with TopologyWriteRefusedError when the
 * broker refuses the write for a cause that clears by itself.
 */
export interface TopologyStore {
	/** Whether the broker can refuse publishes past a topic's `maxBytes`. */
	readonly capsTopicBytes: boolean;
	/** Whether the broker refuses publishes past a topic's `maxEntries` itself, so flume need not read the topic's length. */
	readonly capsTopicEntries: boolean;
	/** How many messages the topic's stream holds, zero when the stream is gone. Rejects with `TopologyReadRefusedError` when the broker refuses the read. */
	topicLength(topic: Topic): Promise<number>;
	serverTime(): Promise<number>;
	/**
	 * Rejects with TopologyReadRefusedError, reason disconnected without
	 * reading while the connection is down, and reason permission when the
	 * broker refuses the read to these credentials.
	 */
	readEntry(address: TopologyEntryAddress): Promise<StoredEntry>;
	/** Writes the entry only where none exists. */
	createEntry(address: TopologyEntryAddress, entry: Bytes): Promise<void>;
	/**
	 * Replaces the entry only while it still holds `current`. Resolves false
	 * when another writer changed or removed it first.
	 */
	replaceEntry(
		address: TopologyEntryAddress,
		replacement: EntryReplacement,
	): Promise<boolean>;
	inspectTopic(declaration: TopicDeclaration): Promise<BrokerResource>;
	/** A topic another writer created first counts as created. */
	createTopic(declaration: TopicDeclaration): Promise<void>;
	/** Changes in place each setting of the topic the broker enforces to the declared one, and leaves a topic whose stream is gone as it is. */
	reconcileTopic(declaration: TopicDeclaration): Promise<void>;
	/** Changes in place each setting of the subscription's position the broker enforces to the declared one, and leaves a position that is gone, or that this instance never had, as it is. */
	reconcilePosition(subscription: Subscription): Promise<void>;
	/** Inspects a broadcast subscription's position of this instance alone. */
	inspectPosition(subscription: Subscription): Promise<PositionResource>;
	/**
	 * A position another writer created first counts as created. Rejects with
	 * TopologyLostError when the topic's stream is gone. A `retained` start
	 * puts the new position at the oldest message the topic holds, and a `new`
	 * start at the messages published after it. A broadcast subscription gets
	 * this instance's own position, at the messages published after it
	 * whatever the start.
	 */
	createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<void>;
	/**
	 * Deletes every instance's position of a broadcast subscription. A
	 * position that is missing, or whose stream is, counts as deleted.
	 */
	deletePosition(subscription: SubscriptionAddress): Promise<void>;
	/**
	 * Lists the subscriptions the topic's index holds. A subscription can be
	 * listed whose entry was never written.
	 */
	listSubscriptions(topic: Topic): Promise<readonly SubscriptionAddress[]>;
	/**
	 * Deletes the topic's stream, its gap totals and sweep intents, and its
	 * subscription index where the index is kept apart from the record entries.
	 * A missing stream counts as deleted.
	 */
	deleteTopic(topic: Topic): Promise<void>;
}
