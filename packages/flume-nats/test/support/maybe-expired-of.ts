import {
	ParkedExpiryTotals,
	RetentionSweep,
	SubscriptionAddress,
} from "@joaofnds/flume/adapter";

import { maybeGapsOf } from "./maybe-gaps-of";

export async function maybeExpiredOf(
	retention: RetentionSweep,
	subscription: SubscriptionAddress,
): Promise<ParkedExpiryTotals | undefined> {
	const gaps = await maybeGapsOf(retention, subscription);
	return gaps?.parked;
}
