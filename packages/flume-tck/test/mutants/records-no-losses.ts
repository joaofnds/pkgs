import { LostResource, SubscriptionAddress } from "@joaofnds/flume";
import { RetentionSweepDecorator } from "@joaofnds/flume-test-support";

export class RecordsNoLosses extends RetentionSweepDecorator {
	override async lost(
		_subscription: SubscriptionAddress,
		_resource: LostResource,
	): Promise<void> {}
}
