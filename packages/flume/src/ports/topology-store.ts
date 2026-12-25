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

export type EntryAt = (serverTimeMs: number) => Bytes;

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

export interface PresentTopic {
	readonly kind: "present";
	readonly settings: readonly BrokerSetting[];
}

export interface PresentPosition {
	readonly kind: "present";
	readonly settings: readonly BrokerSetting[];
	readonly leaseMs?: number;
}

export type BrokerResource = { readonly kind: "absent" } | PresentTopic;

export type PositionResource =
	| {
			readonly kind: "absent";
			/** `messages` when the topic stream, the position or its redrive route is gone, and `parking` when its parking is. */
			readonly lost: LostResources;
	  }
	| PresentPosition;

/**
 * Each call settles within a bound of the adapter's own. A read rejects with
 * TopologyReadRefusedError: reason disconnected while the connection is down
 * or when it breaks before the reply, permission when the broker denies these
 * credentials the read, and unavailable when the broker cannot answer for a
 * cause that clears by itself. A method that writes rejects with
 * TopologyWriteRefusedError: reason memory or unavailable when the broker
 * refuses the write for a cause that clears by itself or leaves it unanswered,
 * and permission when it denies these credentials the write. A write the
 * broker can never hold because of one of the adapter's options rejects with
 * the InvalidFlumeConfigurationError that names it.
 */
export interface TopologyStore {
	readonly capsTopicBytes: boolean;
	readonly capsTopicEntries: boolean;
	/** How many messages the topic's stream holds, zero when the stream is gone. */
	topicLength(topic: Topic): Promise<number>;
	/** Rejects with TopologyLostError when the broker tells its time only through the record, and the record is gone. */
	serverTime(): Promise<number>;
	readEntry(address: TopologyEntryAddress): Promise<StoredEntry>;
	/**
	 * Writes the entry `entryAt` gives for the server's time where none exists,
	 * and resolves with the entry then stored.
	 */
	createEntry(address: TopologyEntryAddress, entryAt: EntryAt): Promise<Bytes>;
	/**
	 * Replaces the entry only while it still holds `current`. Resolves false
	 * when another writer changed or removed it first, and may resolve false for
	 * its own write when the broker's answer to it was lost.
	 */
	replaceEntry(
		address: TopologyEntryAddress,
		replacement: EntryReplacement,
	): Promise<boolean>;
	inspectTopic(declaration: TopicDeclaration): Promise<BrokerResource>;
	/**
	 * Resolves with the topic the broker then holds. A topic another writer
	 * created first counts as created. Rejects with TopologyLostError when the
	 * topic is gone again.
	 */
	createTopic(declaration: TopicDeclaration): Promise<PresentTopic>;
	/** Leaves a topic whose stream is gone as it is. */
	reconcileTopic(declaration: TopicDeclaration): Promise<void>;
	/** Leaves a position that is gone, or that this instance never had, as it is. */
	reconcilePosition(subscription: Subscription): Promise<void>;
	/** Inspects a broadcast subscription's position of this instance alone. */
	inspectPosition(subscription: Subscription): Promise<PositionResource>;
	/**
	 * Resolves with the position the broker then holds. A position another
	 * writer created first counts as created. Rejects with TopologyLostError
	 * when the topic's stream or what it created is gone. A `retained` start
	 * puts the new position at the oldest message the topic holds, and a `new`
	 * start at the messages published after it. A broadcast subscription gets
	 * this instance's own position, at the messages published after it
	 * whatever the start. The start decides even where `subscription.from`
	 * differs, as when a lost position is created again.
	 */
	createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PresentPosition>;
	/**
	 * Deletes every instance's position of a broadcast subscription. A
	 * position that is missing, or whose stream is, counts as deleted.
	 */
	deletePosition(subscription: SubscriptionAddress): Promise<void>;
	/**
	 * Lists the topic's retired subscriptions too. A subscription can be listed
	 * whose entry was never written.
	 */
	listSubscriptions(topic: Topic): Promise<readonly SubscriptionAddress[]>;
	/**
	 * Deletes the topic's stream, its gap totals and its sweep intents. A
	 * missing stream counts as deleted.
	 */
	deleteTopic(topic: Topic): Promise<void>;
}
