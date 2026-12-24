import {
	GapTotals,
	RetentionSweep,
	SubscriptionAddress,
} from "@joaofnds/flume";
import { maybeGapsOf } from "./maybe-gaps-of";

export async function maybeTotalsOf(
	retention: RetentionSweep,
	subscription: SubscriptionAddress,
): Promise<GapTotals | undefined> {
	return (await maybeGapsOf(retention, subscription))?.totals;
}
