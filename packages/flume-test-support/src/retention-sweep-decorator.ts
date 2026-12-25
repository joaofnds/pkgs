import { LostResource, Topic } from "@joaofnds/flume";
import {
	InstancePosition,
	PositionObservation,
	RetentionSweep,
	SubscriptionAddress,
	SubscriptionBacklog,
	SubscriptionGaps,
	TopicSweep,
} from "@joaofnds/flume/adapter";

export class RetentionSweepDecorator implements RetentionSweep {
	constructor(protected readonly inner: RetentionSweep) {}

	sweep(sweep: TopicSweep): Promise<void> {
		return this.inner.sweep(sweep);
	}

	gaps(topic: Topic): Promise<readonly SubscriptionGaps[]> {
		return this.inner.gaps(topic);
	}

	backlog(topic: Topic): Promise<readonly SubscriptionBacklog[]> {
		return this.inner.backlog(topic);
	}

	recordLoss(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		return this.inner.recordLoss(subscription, resource);
	}

	observePositions(topic: Topic): Promise<PositionObservation> {
		return this.inner.observePositions(topic);
	}

	deleteInstancePosition(position: InstancePosition): Promise<void> {
		return this.inner.deleteInstancePosition(position);
	}
}
