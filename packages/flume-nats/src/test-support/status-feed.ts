import { Clock, SystemClock } from "@joaofnds/flume";
import { Status } from "@nats-io/transport-node";

export class StatusFeed implements AsyncIterable<Status> {
	private readonly queued: (Status | Error | "end")[] = [];
	private waiting?: () => void;

	constructor(private readonly clock: Clock = new SystemClock()) {}

	push(item: Status | Error | "end"): Promise<void> {
		this.queued.push(item);
		this.waiting?.();

		return new Promise((resolve) => this.clock.after(0, resolve));
	}

	async *[Symbol.asyncIterator](): AsyncIterator<Status> {
		while (true) {
			const item = this.queued.shift();
			if (item === undefined) {
				await new Promise<void>((resolve) => {
					this.waiting = resolve;
				});
				continue;
			}

			if (item === "end") return;

			if (item instanceof Error) throw item;

			yield item;
		}
	}
}
