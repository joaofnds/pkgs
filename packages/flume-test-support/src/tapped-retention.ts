import { LostResource, Topic } from "@joaofnds/flume";
import {
	PositionObservation,
	RetentionSweep,
	SubscriptionAddress,
} from "@joaofnds/flume/adapter";

import { RetentionSweepDecorator } from "./retention-sweep-decorator";

export interface RetentionTaps {
	recordLoss?(subscription: SubscriptionAddress, resource: LostResource): void;
	observe?(
		read: () => Promise<PositionObservation>,
	): Promise<PositionObservation>;
}

export class TappedRetention extends RetentionSweepDecorator {
	constructor(
		inner: RetentionSweep,
		private readonly taps: RetentionTaps,
	) {
		super(inner);
	}

	override recordLoss(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		this.taps.recordLoss?.(subscription, resource);
		return super.recordLoss(subscription, resource);
	}

	override observePositions(topic: Topic): Promise<PositionObservation> {
		const read = () => super.observePositions(topic);
		return this.taps.observe?.(read) ?? read();
	}
}
