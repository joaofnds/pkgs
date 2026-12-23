import { RetentionSweep, SubscriptionBacklog, Topic } from "@joaofnds/flume";
import { RetentionSweepDecorator } from "./retention-sweep-decorator";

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
