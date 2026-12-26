import { Topic } from "@joaofnds/flume";
import { RetentionSweepDecorator } from "@joaofnds/flume-test-support";
import { SubscriptionBacklog } from "@joaofnds/flume/adapter";

export class SwapsLagAndParked extends RetentionSweepDecorator {
	override async backlog(
		topic: Topic,
	): Promise<readonly SubscriptionBacklog[]> {
		const backlog = await this.inner.backlog(topic);
		return backlog.map(({ subscription, lag, parked }) => ({
			subscription,
			lag: parked,
			parked: lag ?? 0,
		}));
	}
}
