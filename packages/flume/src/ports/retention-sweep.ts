import { RetentionStrategy } from "../domain/retention";
import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";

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
}

export interface RetentionSweep {
	/**
	 * Removes what the topic holds from before the cutoff, and counts each
	 * removal a subscription had not confirmed as a gap of that subscription.
	 */
	sweep(sweep: TopicSweep): Promise<void>;
	/** The gap totals the broker holds for the subscriptions of the topic. */
	gaps(topic: Topic): Promise<readonly SubscriptionGaps[]>;
}
