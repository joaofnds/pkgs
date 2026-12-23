import {
	Broker,
	RetentionSweep,
	SubscriptionGaps,
	SweptGap,
	Topic,
	TopicSweep,
} from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { RetentionSweepDecorator } from "../../src/retention-sweep-decorator";

interface LastCount {
	readonly by: Broker;
	readonly gaps: readonly SweptGap[];
}

/** Counts again, on a sweep that removed nothing, what another instance's sweep of the topic counted, as two sweepers that each count the same removal. */
class RecountingSweep extends RetentionSweepDecorator {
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

		const key = sweep.topic.key();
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

			this.recounted.set(
				subscription,
				(this.recounted.get(subscription) ?? 0) + gap.count,
			);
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
						(this.recounted.get(subscription.key()) ?? 0),
				},
			},
		}));
	}
}

export class CountsAnotherSweepsRemovals extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly last: Map<string, LastCount>,
		private readonly recounted: Map<string, number>,
	) {
		super(inner);
	}

	override get retention(): RetentionSweep {
		return new RecountingSweep(
			this.inner.retention,
			this.inner,
			this.last,
			this.recounted,
		);
	}
}
