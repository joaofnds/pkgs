import {
	GapCount,
	GapTotals,
	ParkedExpiry,
	ParkedExpiryTotals,
	SubscriptionGaps,
	SweptGap,
	Topic,
} from "@joaofnds/flume";
import { GapRecord, Losses, LossRecord, Totals } from "./gap-record";
import { consumerName, subscriptionOfConsumer } from "./nats-names";

const NO_GAPS: Totals = {
	neverDelivered: 0,
	removedWhilePending: 0,
	unknown: 0,
};
const NOTHING_EXPIRED: ParkedExpiryTotals = { expired: 0, unknown: 0 };

export const NO_LOSSES: Losses = { unknown: 0, parkedUnknown: 0 };

export type TotalsByConsumer = Readonly<Record<string, Totals>>;
export type ExpiriesByConsumer = Readonly<Record<string, ParkedExpiryTotals>>;

export function totalsWith(
	totals: TotalsByConsumer,
	{ counts }: { readonly counts: TotalsByConsumer },
): TotalsByConsumer {
	const sum: Record<string, Totals> = { ...totals };

	for (const [consumer, count] of Object.entries(counts)) {
		if (count.neverDelivered + count.removedWhilePending + count.unknown === 0)
			continue;

		const current = sum[consumer] ?? NO_GAPS;

		sum[consumer] = {
			...current,
			neverDelivered: current.neverDelivered + count.neverDelivered,
			removedWhilePending:
				current.removedWhilePending + count.removedWhilePending,
			unknown: current.unknown + count.unknown,
		};
	}

	return sum;
}

export function parkedWith(
	parked: ExpiriesByConsumer,
	expiries: readonly ParkedExpiry[],
): ExpiriesByConsumer {
	const sum: Record<string, ParkedExpiryTotals> = { ...parked };

	for (const { subscription, count, bound } of expiries) {
		const consumer = consumerName(subscription);
		const current = sum[consumer] ?? NOTHING_EXPIRED;

		sum[consumer] =
			bound === "exact"
				? { ...current, expired: current.expired + count }
				: { ...current, unknown: current.unknown + count };
	}

	return sum;
}

/** A dead sweep's purge replies are gone, so each parking it recorded lost an unknown number of expired messages. */
export function unknownExpiries(
	topic: Topic,
	consumers: readonly string[],
): readonly ParkedExpiry[] {
	return consumers.flatMap((consumer): ParkedExpiry[] => {
		const subscription = subscriptionOfConsumer(topic, consumer);
		if (subscription === undefined) return [];

		return [{ subscription, count: 1, bound: "unknown" }];
	});
}

/** What a write of the counts adds to each subscription's totals, each an upper bound as `upperBounds` says. */
export function sweptGaps(
	topic: Topic,
	counts: TotalsByConsumer,
): readonly SweptGap[] {
	return Object.entries(counts).flatMap(([consumer, count]) => {
		const subscription = subscriptionOfConsumer(topic, consumer);
		if (subscription === undefined) return [];

		const gaps: SweptGap[] = [
			{
				subscription,
				cause: "never-delivered",
				count: count.neverDelivered,
				bound: "atMost",
			},
			{
				subscription,
				cause: "removed-while-pending",
				count: count.removedWhilePending,
				bound: "atMost",
			},
			{
				subscription,
				cause: "unknown",
				count: count.unknown,
				bound: "unknown",
			},
		];

		return gaps.filter((gap) => gap.count > 0);
	});
}

/** The totals of each subscription the topic's gap record or its loss record names. */
export function subscriptionGaps(
	topic: Topic,
	{ totals, parked = {} }: GapRecord,
	losses: LossRecord,
): readonly SubscriptionGaps[] {
	const consumers = new Set([totals, parked, losses].flatMap(Object.keys));

	return [...consumers].flatMap((consumer) => {
		const subscription = subscriptionOfConsumer(topic, consumer);
		if (subscription === undefined) return [];

		const lost = losses[consumer] ?? NO_LOSSES;
		const expired = parked[consumer] ?? NOTHING_EXPIRED;

		return [
			{
				subscription,
				totals: upperBounds(totals[consumer] ?? NO_GAPS, lost),
				parked: {
					...expired,
					unknown: expired.unknown + lost.parkedUnknown,
				},
			},
		];
	});
}

/** The counts read each consumer's position apart from the purge, so each one is an upper bound. */
function upperBounds(totals: Totals, lost: Losses): GapTotals {
	return {
		neverDelivered: atMost(totals.neverDelivered),
		removedWhilePending: atMost(totals.removedWhilePending),
		unknown: totals.unknown + lost.unknown,
	};
}

function atMost(count: number): GapCount {
	return { count, bound: count === 0 ? "exact" : "atMost" };
}
