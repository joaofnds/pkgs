import { LostResource, Topic } from "@joaofnds/flume";
import {
	GapTotals,
	ParkedExpiry,
	SubscriptionAddress,
	SubscriptionGaps,
	SweptGap,
} from "@joaofnds/flume/adapter";

import { RedisConnection } from "./redis-connection";
import { gapsKey, groupName, maybeSubscriptionOfGroup } from "./redis-keys";

const GAP_FIELDS = [
	"never",
	"neverAtMost",
	"pending",
	"unknown",
	"parkedExpired",
	"parkedUnknown",
] as const;

type GapField = (typeof GAP_FIELDS)[number];
type GapCounts = Record<GapField, number>;

const NOTHING_LOST: GapCounts = {
	never: 0,
	neverAtMost: 0,
	pending: 0,
	unknown: 0,
	parkedExpired: 0,
	parkedUnknown: 0,
};

export interface GapIncrement {
	readonly field: string;
	readonly count: number;
}

export class GapTotalsStore {
	constructor(private readonly control: RedisConnection) {}

	async recordLoss(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		await this.control.hIncrBy(
			gapsKey(subscription.topic),
			fieldOf(
				subscription,
				resource === "parking" ? "parkedUnknown" : "unknown",
			),
			1,
		);
	}

	async read(topic: Topic): Promise<readonly SubscriptionGaps[]> {
		const fields = await this.control.hGetAll(gapsKey(topic));
		return Array.from(countsByGroup(fields)).flatMap(([group, counts]) => {
			const subscription = maybeSubscriptionOfGroup(topic, group);
			if (subscription === undefined) return [];

			return [
				{
					subscription,
					totals: totalsOf(counts),
					parked: {
						expired: counts.parkedExpired,
						unknown: counts.parkedUnknown,
					},
				},
			];
		});
	}
}

export function gapIncrement(gap: SweptGap): GapIncrement {
	return { field: fieldOf(gap.subscription, causeOf(gap)), count: gap.count };
}

export function expiryIncrement({
	subscription,
	count,
	bound,
}: ParkedExpiry): GapIncrement {
	const cause = bound === "exact" ? "parkedExpired" : "parkedUnknown";
	return { field: fieldOf(subscription, cause), count };
}

function causeOf({ cause, bound }: SweptGap): GapField {
	if (cause === "removed-while-pending") return "pending";

	if (cause === "unknown") return "unknown";

	return bound === "exact" ? "never" : "neverAtMost";
}

function fieldOf(subscription: SubscriptionAddress, cause: GapField): string {
	return `${groupName(subscription)}:${cause}`;
}

function countsByGroup(
	fields: Readonly<Record<string, string>>,
): ReadonlyMap<string, GapCounts> {
	const counts = new Map<string, GapCounts>();

	for (const [field, value] of Object.entries(fields)) {
		const separator = field.lastIndexOf(":");
		const group = field.slice(0, separator);
		const cause = field.slice(separator + 1);
		if (!isGapField(cause)) continue;

		counts.set(group, {
			...countsOf(counts, group),
			[cause]: Number(value),
		});
	}

	return counts;
}

function countsOf(
	counts: ReadonlyMap<string, GapCounts>,
	group: string,
): GapCounts {
	const known = counts.get(group);
	if (known === undefined) return NOTHING_LOST;

	return known;
}

function isGapField(cause: string): cause is GapField {
	return GAP_FIELDS.some((field) => field === cause);
}

function totalsOf({
	never,
	neverAtMost,
	pending,
	unknown,
}: GapCounts): GapTotals {
	return {
		neverDelivered: {
			count: never + neverAtMost,
			bound: neverAtMost > 0 ? "atMost" : "exact",
		},
		removedWhilePending: { count: pending, bound: "exact" },
		unknown,
	};
}
