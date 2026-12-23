import { RetentionStrategy } from "../domain/retention";
import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";

/** The least share of its period that passes between two sweeps of a topic by one instance. A sweep that ran within this share of a period stands for one by any other instance. */
export const SHORTEST_SWEEP_SHARE = 0.8;

export interface TopicSweep {
	readonly topic: Topic;
	readonly strategy: RetentionStrategy;
	/** Server time, in ms, before which the topic's age has passed. */
	readonly cutoffMs: number;
	/** How often the topic is swept: an intent older than twice this belongs to a sweep that died. */
	readonly periodMs: number;
	/** Aborts once the sweep's period has passed, and the sweep stops at its next chunk boundary. */
	readonly signal: AbortSignal;
	/** Takes each count the sweep adds to a subscription's gap totals, once the write that adds it lands. */
	readonly counted: (gap: SweptGap) => void;
	/** The parking of each subscription of the topic that parks, its own service's or another's. */
	readonly parkings: readonly ParkingSweep[];
	/** Takes each count the sweep adds to a subscription's expired parked messages, once the write that adds it lands. */
	readonly expired: (expiry: ParkedExpiry) => void;
}

export interface ParkingSweep {
	readonly subscription: SubscriptionAddress;
	/** Server time, in ms, before which a parked message has passed the subscription's parking age. */
	readonly cutoffMs: number;
}

/** Parked messages one sweep removed past their parking age, or, bound unknown, removals no count could size. */
export interface ParkedExpiry {
	readonly subscription: SubscriptionAddress;
	readonly count: number;
	readonly bound: "exact" | "unknown";
}

/** The parked messages the broker removed past their parking age since the subscription was created. */
export interface ParkedExpiryTotals {
	readonly expired: number;
	/** How many removals no count could size. */
	readonly unknown: number;
}

/** Whether a count is the number removed, or a number the removals did not exceed. */
export type CountBound = "exact" | "atMost";

export interface GapCount {
	readonly count: number;
	readonly bound: CountBound;
}

/** What the broker removed before a subscription confirmed it, counted by cause since the subscription was created. */
export interface GapTotals {
	readonly neverDelivered: GapCount;
	readonly removedWhilePending: GapCount;
	/** How many gaps no count could size. */
	readonly unknown: number;
}

export type CountedCause = "never-delivered" | "removed-while-pending";

/** A count one sweep added to a subscription's gap totals. */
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

/** What the broker holds for a subscription that it has not finished with. */
export interface SubscriptionBacklog {
	readonly subscription: SubscriptionAddress;
	/** How many messages the broker holds that it has not yet delivered to the subscription, on a broker that can say. */
	readonly lag?: number;
	/** How many messages the subscription's parking holds. */
	readonly parked: number;
}

export interface RetentionSweep {
	/**
	 * Removes what the topic holds from before the cutoff, and counts each
	 * removal a subscription had not confirmed as a gap of that subscription.
	 * Removes each parking's messages from before its cutoff, and counts them
	 * as the subscription's expired parked messages. A step the broker refuses
	 * for permission rejects the sweep with a `SweepRefusedError` once,
	 * after the steps it may run, and later sweeps skip it, as
	 * `PermittedSteps` keeps.
	 */
	sweep(sweep: TopicSweep): Promise<void>;
	/** The gap and expired parked totals the broker holds for the subscriptions of the topic. */
	gaps(topic: Topic): Promise<readonly SubscriptionGaps[]>;
	/** The backlog the broker holds for each competing subscription of the topic. */
	backlog(topic: Topic): Promise<readonly SubscriptionBacklog[]>;
	/**
	 * Adds one gap of unknown size to the subscription's gap totals for
	 * messages it lost with a stream or position deleted outside flume, or,
	 * for its parking, one removal no count could size to its expired parked
	 * messages.
	 */
	lost(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void>;
	/** Reads the broadcast positions the topic holds, each instance's own, with the activity the broker shows for each. A broker that removes dead positions itself shows none. */
	observePositions(topic: Topic): Promise<PositionObservation>;
	/** Deletes one instance's broadcast position. Deleting one that is gone succeeds. */
	deleteInstancePosition(position: InstancePosition): Promise<void>;
}

/** One instance's broadcast position of a subscription. */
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

/** What a subscription lost with a resource deleted outside flume. */
export type LostResource = "messages" | "parking";

/** Each thing a subscription lost at once, at least one. */
export type LostResources = readonly [LostResource, ...LostResource[]];
