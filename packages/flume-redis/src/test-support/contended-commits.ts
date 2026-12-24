import { Clock } from "@joaofnds/flume";
import { WatchError } from "redis";

export class ContendedCommits {
	private readonly startedAtMs: number[] = [];

	constructor(
		private readonly clock: Clock,
		private readonly aborts: number,
	) {}

	get attempts(): number {
		return this.startedAtMs.length;
	}

	get waitsMs(): readonly number[] {
		return this.startedAtMs
			.slice(1)
			.map((startedAtMs, index) => startedAtMs - this.startedAtMs[index]);
	}

	readonly commit = async (): Promise<string> => {
		this.startedAtMs.push(this.clock.monotonicNow());
		if (this.attempts <= this.aborts) throw new WatchError();

		return "committed";
	};
}
