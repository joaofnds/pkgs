import {
	LostResource,
	RetentionSweep,
	SubscriptionAddress,
} from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { RetentionSweepDecorator } from "../../src/retention-sweep-decorator";

class LossForgettingSweep extends RetentionSweepDecorator {
	override async lost(
		_subscription: SubscriptionAddress,
		_resource: LostResource,
	): Promise<void> {}
}

/** Accepts the record of a lost resource and writes nothing, so no gap of unknown size ever reaches the totals. */
export class RecordsNoLosses extends BrokerDecorator {
	override get retention(): RetentionSweep {
		return new LossForgettingSweep(this.inner.retention);
	}
}
