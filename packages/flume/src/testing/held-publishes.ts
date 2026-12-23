import { HeldPublish } from "./held-publish";

interface CountWaiter {
	readonly count: number;
	readonly reached: () => void;
}

/** The publishes a test holds before the server stores them. */
export class HeldPublishes {
	readonly all: HeldPublish[] = [];
	private readonly waiters: CountWaiter[] = [];

	hold(publish: HeldPublish): Promise<void> {
		this.all.push(publish);
		this.wake();

		return publish.settled;
	}

	reached(count: number): Promise<void> {
		const reached = Promise.withResolvers<void>();

		this.waiters.push({ count, reached: reached.resolve });
		this.wake();

		return reached.promise;
	}

	private wake(): void {
		for (const waiter of [...this.waiters]) {
			if (this.all.length < waiter.count) continue;

			this.waiters.splice(this.waiters.indexOf(waiter), 1);
			waiter.reached();
		}
	}
}
