import { LostResource, SubscriptionAddress } from "@joaofnds/flume";
import { RetentionSweepDecorator } from "../../src/retention-sweep-decorator";

/** Accepts the record of a lost resource and writes nothing, so no gap of unknown size ever reaches the totals. */
export class RecordsNoLosses extends RetentionSweepDecorator {
	override async lost(
		_subscription: SubscriptionAddress,
		_resource: LostResource,
	): Promise<void> {}
}
