import { MemoryUse } from "../ports/consumer";
import { ConsumerState } from "../ports/consumer-observation";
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

export interface UnknownCount {
	readonly count: number;
	readonly bound: "unknown";
}

export interface SubscriptionGapStatus extends SubscriptionSource {
	readonly neverDelivered: GapCount;
	readonly removedWhilePending: GapCount;
	readonly unknown: UnknownCount;
	readonly parkedExpired: { readonly count: number; readonly bound: "exact" };
	readonly parkedUnknown: UnknownCount;
}

export interface SubscriptionBacklogStatus extends SubscriptionSource {
	readonly lag?: number;
	readonly parked: number;
}

export interface SubscriptionStatus extends SubscriptionObservation {
	readonly state: ConsumerState;
	readonly dropped: number;
}

export interface FlumeStatus {
	readonly connected: boolean;
	readonly memory?: MemoryUse;
	readonly drift: readonly TopologyDriftObservation[];
	readonly gaps: readonly SubscriptionGapStatus[];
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

export function memoryStatus(
	memory: MemoryUse | undefined,
): MemoryUse | undefined {
	if (memory === undefined) return undefined;

	const { usedBytes, maxBytes } = memory;

	return Object.freeze({ usedBytes, maxBytes });
}
