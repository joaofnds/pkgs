import { MemoryUse } from "../ports/consumer";
import {
	SubscriptionObservation,
	TopologyDriftObservation,
} from "../ports/probe";
import {
	GapCount,
	SubscriptionBacklog,
	SubscriptionGaps,
} from "../ports/retention-sweep";
import { SubscriptionSource, subscriptionSource } from "./entry-source";
import { SubscriptionState } from "./subscription-wait";

/** Counts the losses, since nothing says how many events each one took. */
export interface UnknownCount {
	readonly count: number;
	readonly bound: "unknown";
}

export interface SubscriptionGapStatus extends SubscriptionSource {
	/** Events that reached their age before the subscription read them. */
	readonly neverDelivered: GapCount;
	/** Events that reached their age while being handled or retried. */
	readonly removedWhilePending: GapCount;
	/** Losses of unknown size, as when a topic was deleted by hand. */
	readonly unknown: UnknownCount;
	/** Parked events that reached `parkingAgeMs`. */
	readonly parkedExpired: { readonly count: number; readonly bound: "exact" };
	/** The same as `unknown`, for parked events. */
	readonly parkedUnknown: UnknownCount;
}

export interface SubscriptionBacklogStatus extends SubscriptionSource {
	/**
	 * Events never sent to the subscription. Absent while the server cannot count
	 * them.
	 */
	readonly lag?: number;
	readonly parked: number;
}

export interface SubscriptionStatus extends SubscriptionObservation {
	readonly state: SubscriptionState;
	/** Events a broadcast subscription gave up on in this instance. */
	readonly dropped: number;
}

export interface FlumeStatus {
	readonly connected: boolean;
	/** What the server uses and may use. Only Redis reports it. */
	readonly memory?: MemoryUse;
	/** Settings that differ between the code and the server, which applies its own. */
	readonly drift: readonly TopologyDriftObservation[];
	/** Events that left a topic before a subscription confirmed them. */
	readonly gaps: readonly SubscriptionGapStatus[];
	/**
	 * What waits on the topics this instance uses, for the subscriptions of every
	 * service. Broadcast ones are left out.
	 */
	readonly backlog: readonly SubscriptionBacklogStatus[];
	readonly subscriptions: readonly SubscriptionStatus[];
}

export function gapStatus({
	subscription,
	totals,
	parked,
}: SubscriptionGaps): SubscriptionGapStatus {
	return Object.freeze({
		...subscriptionSource(subscription),
		neverDelivered: Object.freeze({ ...totals.neverDelivered }),
		removedWhilePending: Object.freeze({ ...totals.removedWhilePending }),
		unknown: Object.freeze({ count: totals.unknown, bound: "unknown" }),
		parkedExpired: Object.freeze({ count: parked.expired, bound: "exact" }),
		parkedUnknown: Object.freeze({ count: parked.unknown, bound: "unknown" }),
	});
}

export function backlogStatus({
	subscription,
	lag,
	parked,
}: SubscriptionBacklog): SubscriptionBacklogStatus {
	return Object.freeze({
		...subscriptionSource(subscription),
		lag,
		parked,
	});
}

export function memoryStatus({ usedBytes, maxBytes }: MemoryUse): MemoryUse {
	return Object.freeze({ usedBytes, maxBytes });
}
