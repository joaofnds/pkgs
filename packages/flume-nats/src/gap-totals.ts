import { GapCount, Topic } from "@joaofnds/flume";
import {
	GapTotals,
	ParkedExpiry,
	ParkedExpiryTotals,
	SubscriptionGaps,
	SweptGap,
} from "@joaofnds/flume/adapter";

import { GapRecord, Losses, LossRecord, Totals } from "./gap-record";
import { consumerName, maybeSubscriptionOfConsumer } from "./nats-names";

const NO_GAPS: Totals = {
	neverDelivered: 0,
	removedWhilePending: 0,
	unknown: 0,
};
const NOTHING_EXPIRED: ParkedExpiryTotals = { expired: 0, unknown: 0 };

const NO_LOSSES: Losses = { unknown: 0, parkedUnknown: 0 };

export type TotalsByConsumer = Readonly<Record<string, Totals>>;
export type ExpiriesByConsumer = Readonly<Record<string, ParkedExpiryTotals>>;

export function totalsWith(
	totals: TotalsByConsumer,
	{ counts }: { readonly counts: TotalsByConsumer },
): TotalsByConsumer {
	const sum: Record<string, Totals> = { ...totals };

	for (const [consumer, count] of Object.entries(counts)) {
		if (
			count.neverDelivered + count.removedWhilePending + count.unknown ===
			0
		) {
			continue;
		}

		const current = totalsOf(sum, consumer);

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
		const current = expiriesOf(sum, consumer);

		sum[consumer] =
			bound === "exact"
				? { ...current, expired: current.expired + count }
				: { ...current, unknown: current.unknown + count };
	}

	return sum;
}

function totalsOf(totals: TotalsByConsumer, consumer: string): Totals {
	const known = totals[consumer];
	if (known === undefined) return NO_GAPS;

	return known;
}

function expiriesOf(
	expiries: ExpiriesByConsumer,
	consumer: string,
): ParkedExpiryTotals {
	const known = expiries[consumer];
	if (known === undefined) return NOTHING_EXPIRED;

	return known;
}

export function unknownExpiries(
	topic: Topic,
	consumers: readonly string[],
): readonly ParkedExpiry[] {
	return consumers.flatMap((consumer): ParkedExpiry[] => {
		const subscription = maybeSubscriptionOfConsumer(topic, consumer);
		if (subscription === undefined) return [];

		return [{ subscription, count: 1, bound: "unknown" }];
	});
}

export function sweptGaps(
	topic: Topic,
	counts: TotalsByConsumer,
): readonly SweptGap[] {
	return Object.entries(counts).flatMap(([consumer, count]) => {
		const subscription = maybeSubscriptionOfConsumer(topic, consumer);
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

export function lossesOf(record: LossRecord, consumer: string): Losses {
	const losses = record[consumer];
	if (losses === undefined) return NO_LOSSES;

	return losses;
}

export function subscriptionGaps(
	topic: Topic,
	{ totals, parked }: GapRecord,
	losses: LossRecord,
): readonly SubscriptionGaps[] {
	const consumers = new Set([totals, parked, losses].flatMap(Object.keys));
	return Array.from(consumers).flatMap((consumer) => {
		const subscription = maybeSubscriptionOfConsumer(topic, consumer);
		if (subscription === undefined) return [];

		const lost = lossesOf(losses, consumer);
		const expired = expiriesOf(parked, consumer);

		return [
			{
				subscription,
				totals: upperBounds(totalsOf(totals, consumer), lost),
				parked: {
					...expired,
					unknown: expired.unknown + lost.parkedUnknown,
				},
			},
		];
	});
}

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
