import { SubscriptionBacklog, Topic } from "@joaofnds/flume";
import { RetentionSweepDecorator } from "../../src/retention-sweep-decorator";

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
