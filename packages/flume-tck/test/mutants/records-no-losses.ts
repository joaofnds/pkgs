import { LostResource } from "@joaofnds/flume";
import { SubscriptionAddress } from "@joaofnds/flume/adapter";
import { RetentionSweepDecorator } from "@joaofnds/flume-test-support";

export class RecordsNoLosses extends RetentionSweepDecorator {
	override async recordLoss(
		_subscription: SubscriptionAddress,
		_resource: LostResource,
	): Promise<void> {}
}
