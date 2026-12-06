import {
	LostResource,
	RetentionSweep,
	SubscriptionAddress,
	SubscriptionGaps,
	Topic,
	TopicSweep,
} from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";

class NeverDeliveredGaps implements RetentionSweep {
	constructor(private readonly inner: RetentionSweep) {}

	sweep(sweep: TopicSweep): Promise<void> {
		return this.inner.sweep(sweep);
	}

	lost(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		return this.inner.lost(subscription, resource);
	}

	async gaps(topic: Topic): Promise<readonly SubscriptionGaps[]> {
		const gaps = await this.inner.gaps(topic);

		return gaps.map(({ subscription, totals, parked }) => ({
			subscription,
			parked,
			totals: {
				neverDelivered: {
					count: totals.neverDelivered.count + totals.removedWhilePending.count,
					bound: totals.neverDelivered.bound,
				},
				removedWhilePending: { count: 0, bound: "exact" as const },
				unknown: totals.unknown,
			},
		}));
	}
}

export class CountsEveryRemovalAsNeverDelivered extends BrokerDecorator {
	override get retention(): RetentionSweep {
		return new NeverDeliveredGaps(this.inner.retention);
	}
}
