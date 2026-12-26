import { Topic } from "@joaofnds/flume";
import { RetentionSweepDecorator } from "@joaofnds/flume-test-support";
import { SubscriptionGaps } from "@joaofnds/flume/adapter";

export class CountsEveryRemovalAsNeverDelivered extends RetentionSweepDecorator {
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
