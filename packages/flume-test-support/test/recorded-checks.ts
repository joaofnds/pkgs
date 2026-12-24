import { Clock } from "@joaofnds/flume";

export class RecordedChecks {
	readonly checkedAfterMs: number[] = [];
	private readonly madeAtMs: number;

	constructor(
		private readonly clock: Clock,
		private readonly answer: () => boolean | Promise<boolean>,
	) {
		this.madeAtMs = clock.monotonicNow();
	}

	readonly met = (): boolean | Promise<boolean> => {
		this.checkedAfterMs.push(this.clock.monotonicNow() - this.madeAtMs);

		return this.answer();
	};
}
