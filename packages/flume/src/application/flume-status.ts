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

/** How many removals no count could size. */
export interface UnknownCount {
	readonly count: number;
	readonly bound: "unknown";
}

/** What the broker removed before a subscription confirmed it, and from its parking, since the subscription was created. */
export interface SubscriptionGapStatus extends SubscriptionName {
	readonly neverDelivered: GapCount;
	readonly removedWhilePending: GapCount;
	readonly unknown: UnknownCount;
	readonly parkedExpired: { readonly count: number; readonly bound: "exact" };
	readonly parkedUnknown: UnknownCount;
}

export interface SubscriptionBacklogStatus extends SubscriptionName {
	/** How many messages the broker holds that it has not yet delivered to the subscription, on a broker that can say. */
	readonly lag?: number;
	/** How many messages the subscription's parking holds. */
	readonly parked: number;
}

export interface SubscriptionStatus extends SubscriptionIdentity {
	readonly state: ConsumerState;
	/** How many broadcast deliveries this instance dropped. */
	readonly dropped: number;
}

export interface FlumeStatus {
	readonly connected: boolean;
	/** The memory use the broker last read, on a broker whose server reports it. */
	readonly memory?: MemoryUse;
	readonly drift: readonly TopologyDriftObservation[];
	/** As last read, at the start and once a sweep, for the subscriptions of every topic the instance uses. */
	readonly gaps: readonly SubscriptionGapStatus[];
	/** As last read, at the start and once a sweep, for the competing subscriptions of every topic the instance uses. */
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
