import {
	ParkedExpiryTotals,
	RetentionSweep,
	SubscriptionAddress,
} from "@joaofnds/flume";
import { maybeGapsOf } from "./maybe-gaps-of";

export async function maybeExpiredOf(
	retention: RetentionSweep,
	subscription: SubscriptionAddress,
): Promise<ParkedExpiryTotals | undefined> {
	return (await maybeGapsOf(retention, subscription))?.parked;
}
