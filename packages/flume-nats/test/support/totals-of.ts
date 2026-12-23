import {
	GapTotals,
	RetentionSweep,
	SubscriptionAddress,
} from "@joaofnds/flume";
import { gapsOf } from "./gaps-of";

export async function totalsOf(
	retention: RetentionSweep,
	subscription: SubscriptionAddress,
): Promise<GapTotals | undefined> {
	return (await gapsOf(retention, subscription))?.totals;
}
