import { RetentionSweep, SubscriptionBacklog, Topic } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { RetentionSweepDecorator } from "../../src/retention-sweep-decorator";

class SwappedBacklog extends RetentionSweepDecorator {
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

export class SwapsLagAndParked extends BrokerDecorator {
	override get retention(): RetentionSweep {
		return new SwappedBacklog(this.inner.retention);
	}
}
