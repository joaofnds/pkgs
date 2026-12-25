import { SubscriptionSource } from "../application/entry-source";
import { SubscriptionGapStatus } from "../index";

export function gapTotals(
	source: SubscriptionSource,
	counted: Partial<SubscriptionGapStatus>,
): SubscriptionGapStatus {
	return {
		...source,
		neverDelivered: { count: 0, bound: "exact" },
		removedWhilePending: { count: 0, bound: "exact" },
		unknown: { count: 0, bound: "unknown" },
		parkedExpired: { count: 0, bound: "exact" },
		parkedUnknown: { count: 0, bound: "unknown" },
		...counted,
	};
}
