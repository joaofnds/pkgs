import { Topic } from "@joaofnds/flume";
import {
	Broker,
	RetentionSweep,
	SubscriptionGaps,
	SweptGap,
	TopicSweep,
} from "@joaofnds/flume/adapter";
import { RetentionSweepDecorator } from "@joaofnds/flume-test-support";

export interface LastCount {
	readonly by: Broker;
	readonly gaps: readonly SweptGap[];
}

export class CountsAnotherSweepsRemovals extends RetentionSweepDecorator {
	constructor(
		inner: RetentionSweep,
		private readonly by: Broker,
		private readonly last: Map<string, LastCount>,
		private readonly recounted: Map<string, number>,
	) {
		super(inner);
	}

	override async sweep(sweep: TopicSweep): Promise<void> {
		const gaps: SweptGap[] = [];

		await this.inner.sweep({
			...sweep,
			counted: (gap) => {
				gaps.push(gap);
				sweep.counted(gap);
			},
		});

		const key = sweep.topic.name;
		const earlier = this.last.get(key);

		if (gaps.length > 0) {
			this.last.set(key, { by: this.by, gaps });
			return;
		}

		if (earlier === undefined || earlier.by === this.by) return;

		this.last.delete(key);

		for (const gap of earlier.gaps) {
			if (gap.cause !== "never-delivered") continue;

			const subscription = gap.subscription.key();
			const recounted = this.recountedUnder(subscription);

			this.recounted.set(subscription, recounted + gap.count);
			sweep.counted(gap);
		}
	}

	override async gaps(topic: Topic): Promise<readonly SubscriptionGaps[]> {
		const gaps = await this.inner.gaps(topic);
		return gaps.map(({ subscription, totals, parked }) => ({
			subscription,
			parked,
			totals: {
				...totals,
				neverDelivered: {
					...totals.neverDelivered,
					count:
						totals.neverDelivered.count +
						this.recountedUnder(subscription.key()),
				},
			},
		}));
	}

	private recountedUnder(subscription: string): number {
		const recounted = this.recounted.get(subscription);
		if (recounted === undefined) return 0;

		return recounted;
	}
}
