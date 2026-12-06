import {
	LostResource,
	RetentionSweep,
	SubscriptionAddress,
	SubscriptionGaps,
	Topic,
	TopicSweep,
} from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";

class LossForgettingSweep implements RetentionSweep {
	constructor(private readonly inner: RetentionSweep) {}

	sweep(sweep: TopicSweep): Promise<void> {
		return this.inner.sweep(sweep);
	}

	gaps(topic: Topic): Promise<readonly SubscriptionGaps[]> {
		return this.inner.gaps(topic);
	}

	async lost(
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
