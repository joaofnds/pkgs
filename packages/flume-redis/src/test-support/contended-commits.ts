import { Clock } from "@joaofnds/flume";
import { WatchError } from "redis";

export class ContendedCommits {
	readonly startedAt: number[] = [];

	constructor(
		private readonly clock: Clock,
		private readonly aborts: number,
	) {}

	readonly commit = async (): Promise<string> => {
		this.startedAt.push(this.clock.monotonicNow());
		if (this.startedAt.length <= this.aborts) throw new WatchError();

		return "committed";
	};
}
