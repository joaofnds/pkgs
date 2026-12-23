import { Clock } from "@joaofnds/flume";

export class RecordedChecks {
	readonly checkedAt: number[] = [];

	constructor(
		private readonly clock: Clock,
		private readonly answer: () => boolean | Promise<boolean>,
	) {}

	readonly met = (): boolean | Promise<boolean> => {
		this.checkedAt.push(this.clock.monotonicNow());
		return this.answer();
	};
}
