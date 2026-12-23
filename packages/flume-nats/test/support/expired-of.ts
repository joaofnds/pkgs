import {
	ParkedExpiryTotals,
	RetentionSweep,
	SubscriptionAddress,
} from "@joaofnds/flume";
import { gapsOf } from "./gaps-of";

export async function expiredOf(
	retention: RetentionSweep,
	subscription: SubscriptionAddress,
): Promise<ParkedExpiryTotals | undefined> {
	return (await gapsOf(retention, subscription))?.parked;
}
