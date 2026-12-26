import { LostResource } from "@joaofnds/flume";
import { RetentionSweepDecorator } from "@joaofnds/flume-test-support";
import { SubscriptionAddress } from "@joaofnds/flume/adapter";

export class RecordsNoLosses extends RetentionSweepDecorator {
	override async recordLoss(
		_subscription: SubscriptionAddress,
		_resource: LostResource,
	): Promise<void> {}
}
