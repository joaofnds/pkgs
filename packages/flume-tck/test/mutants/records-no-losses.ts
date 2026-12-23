import { LostResource, SubscriptionAddress } from "@joaofnds/flume";
import { RetentionSweepDecorator } from "../../src/retention-sweep-decorator";

export class RecordsNoLosses extends RetentionSweepDecorator {
	override async lost(
		_subscription: SubscriptionAddress,
		_resource: LostResource,
	): Promise<void> {}
}
