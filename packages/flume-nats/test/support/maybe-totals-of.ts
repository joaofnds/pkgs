import {
	GapTotals,
	RetentionSweep,
	SubscriptionAddress,
} from "@joaofnds/flume/adapter";

import { maybeGapsOf } from "./maybe-gaps-of";

export async function maybeTotalsOf(
	retention: RetentionSweep,
	subscription: SubscriptionAddress,
): Promise<GapTotals | undefined> {
	const gaps = await maybeGapsOf(retention, subscription);
	return gaps?.totals;
}
