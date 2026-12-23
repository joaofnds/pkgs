import { nextTurn } from "@joaofnds/flume-test-support";
import { Status } from "@nats-io/transport-node";

export class FakeStatusFeed implements AsyncIterable<Status> {
	private readonly queued: (Status | Error | "end")[] = [];
	private waiting?: () => void;

	push(item: Status | Error | "end"): Promise<void> {
		this.queued.push(item);
		this.waiting?.();

		return nextTurn();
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
