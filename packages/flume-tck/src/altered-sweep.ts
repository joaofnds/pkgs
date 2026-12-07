import { RetentionSweep, TopicSweep } from "@joaofnds/flume";
import { RetentionSweepDecorator } from "./retention-sweep-decorator";

/** Runs each sweep through `alter`, and passes every other call to the sweep it wraps. */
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
