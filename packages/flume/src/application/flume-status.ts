import { MemoryUse } from "../ports/consumer";
import { ConsumerState } from "../ports/consumer-observation";
import { TopologyDriftObservation } from "../ports/probe";
import {
	GapCount,
	SubscriptionBacklog,
	SubscriptionGaps,
} from "../ports/retention-sweep";
import { SubscriptionIdentity } from "./worker-subscription";

interface SubscriptionName {
	readonly topic: string;
	readonly namespace: string;
	readonly subscription: string;
}

export interface UnknownCount {
	readonly count: number;
	readonly bound: "unknown";
}

export interface SubscriptionGapStatus extends SubscriptionName {
	readonly neverDelivered: GapCount;
	readonly removedWhilePending: GapCount;
	readonly unknown: UnknownCount;
	readonly parkedExpired: { readonly count: number; readonly bound: "exact" };
	readonly parkedUnknown: UnknownCount;
}

export interface SubscriptionBacklogStatus extends SubscriptionName {
	readonly lag?: number;
	readonly parked: number;
}

export interface SubscriptionStatus extends SubscriptionIdentity {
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
		topic: subscription.topic.name,
		namespace: subscription.namespace,
		subscription: subscription.name,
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
		topic: subscription.topic.name,
		namespace: subscription.namespace,
		subscription: subscription.name,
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
