import { RetentionStrategy } from "../domain/retention";
import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";

export interface TopicSweep {
	readonly topic: Topic;
	readonly strategy: RetentionStrategy;
	readonly cutoffServerMs: number;
	readonly periodMs: number;
	/** Aborts once the sweep's period has passed, and the sweep stops at its next chunk boundary. */
	readonly signal: AbortSignal;
	/** Called once the write that adds the count lands. */
	readonly counted: (gap: SweptGap) => void;
	readonly parkings: readonly ParkingSweep[];
	/** Called once the write that adds the count lands. */
	readonly expired: (expiry: ParkedExpiry) => void;
}

export interface ParkingSweep {
	readonly subscription: SubscriptionAddress;
	readonly cutoffServerMs: number;
}

export interface ParkedExpiry {
	readonly subscription: SubscriptionAddress;
	readonly count: number;
	readonly bound: "exact" | "unknown";
}

export interface ParkedExpiryTotals {
	readonly expired: number;
	readonly unknown: number;
}

export type CountBound = "exact" | "atMost";

export interface GapCount {
	readonly count: number;
	readonly bound: CountBound;
}

export interface GapTotals {
	readonly neverDelivered: GapCount;
	readonly removedWhilePending: GapCount;
	readonly unknown: number;
}

export type CountedCause = "never-delivered" | "removed-while-pending";

export type SweptGap =
	| {
			readonly subscription: SubscriptionAddress;
			readonly cause: CountedCause;
			readonly count: number;
			readonly bound: CountBound;
	  }
	| {
			readonly subscription: SubscriptionAddress;
			readonly cause: "unknown";
			readonly count: number;
			readonly bound: "unknown";
	  };

export interface SubscriptionGaps {
	readonly subscription: SubscriptionAddress;
	readonly totals: GapTotals;
	readonly parked: ParkedExpiryTotals;
}

export interface SubscriptionBacklog {
	readonly subscription: SubscriptionAddress;
	readonly lag?: number;
	readonly parked: number;
}

/** Each call settles within a bound of the adapter's own, since the next sweep waits for it. */
export interface RetentionSweep {
	/**
	 * Removes what the topic holds from before the cutoff, and counts each
	 * removal a subscription had not confirmed as a gap of that subscription.
	 * Removes each parking's messages from before its cutoff, and counts them
	 * as the subscription's expired parked messages. Steps the broker refuses
	 * for permission reject the sweep with one `SweepRefusedError`, after the
	 * steps it may run, and are tried again after a rest. A broker that has no
	 * memory for the sweep, or cannot answer it, rejects it with the reason
	 * `memory` or `unavailable`.
	 */
	sweep(sweep: TopicSweep): Promise<void>;
	gaps(topic: Topic): Promise<readonly SubscriptionGaps[]>;
	backlog(topic: Topic): Promise<readonly SubscriptionBacklog[]>;
	/**
	 * Adds one gap of unknown size to the subscription's gap totals for
	 * messages it lost with a stream or position deleted outside flume, or,
	 * for its parking, one removal no count could size to its expired parked
	 * messages.
	 */
	recordLoss(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void>;
	/** A broker that removes dead positions itself shows none. */
	observePositions(topic: Topic): Promise<PositionObservation>;
	/** Deleting one that is gone succeeds. */
	deleteInstancePosition(position: InstancePosition): Promise<void>;
}

export interface InstancePosition {
	readonly subscription: SubscriptionAddress;
	readonly instanceId: string;
}

export interface ObservedPosition extends InstancePosition {
	readonly activity: PositionActivity;
}

/** What the broker shows of a position's reads and extensions: how long it saw none, or a mark that changes with each one. */
export type PositionActivity =
	| { readonly kind: "idle"; readonly idleMs: number }
	| { readonly kind: "marked"; readonly mark: string };

export interface PositionObservation {
	/** Names the connection that read the observation, and differs once that connection reconnects. */
	readonly connection: string;
	readonly positions: readonly ObservedPosition[];
}

export type LostResource = "messages" | "parking";

export type LostResources = readonly [LostResource, ...LostResource[]];
