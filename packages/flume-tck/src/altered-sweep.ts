import { RetentionSweep, TopicSweep } from "@joaofnds/flume/adapter";
import { RetentionSweepDecorator } from "@joaofnds/flume-test-support";

export class AlteredSweep extends RetentionSweepDecorator {
	constructor(
		inner: RetentionSweep,
		private readonly alter: (
			inner: RetentionSweep,
			sweep: TopicSweep,
		) => Promise<void>,
	) {
		super(inner);
	}

	override sweep(sweep: TopicSweep): Promise<void> {
		return this.alter(this.inner, sweep);
	}
}
