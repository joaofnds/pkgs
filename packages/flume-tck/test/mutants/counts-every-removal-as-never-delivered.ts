import { RetentionSweep, SubscriptionGaps, Topic } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { RetentionSweepDecorator } from "../../src/retention-sweep-decorator";

class NeverDeliveredGaps extends RetentionSweepDecorator {
	override async gaps(topic: Topic): Promise<readonly SubscriptionGaps[]> {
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
