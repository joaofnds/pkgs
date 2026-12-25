import { Topic } from "@joaofnds/flume";
import { RetentionSweep, SubscriptionBacklog } from "@joaofnds/flume/adapter";
import { RetentionSweepDecorator } from "@joaofnds/flume-test-support";

export class RecordedBacklogReads extends RetentionSweepDecorator {
	constructor(
		inner: RetentionSweep,
		private readonly read: (topic: Topic) => void,
	) {
		super(inner);
	}

	override async backlog(
		topic: Topic,
	): Promise<readonly SubscriptionBacklog[]> {
		const backlog = await this.inner.backlog(topic);

		this.read(topic);

		return backlog;
	}
}
