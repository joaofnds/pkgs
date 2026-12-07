import {
	InstancePosition,
	LostResource,
	PositionObservation,
	RetentionSweep,
	SubscriptionAddress,
	SubscriptionBacklog,
	SubscriptionGaps,
	Topic,
	TopicSweep,
} from "@joaofnds/flume";

/** Passes every call to the sweep it wraps, so a wrapper overrides only the calls it alters. */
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

	lost(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		return this.inner.lost(subscription, resource);
	}

	observePositions(topic: Topic): Promise<PositionObservation> {
		return this.inner.observePositions(topic);
	}

	deleteInstancePosition(position: InstancePosition): Promise<void> {
		return this.inner.deleteInstancePosition(position);
	}
}
