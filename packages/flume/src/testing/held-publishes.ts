import { HeldPublish } from "./held-publish";

interface CountWaiter {
	readonly count: number;
	readonly reached: () => void;
}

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

	confirm(): void {
		for (const publish of this.all) publish.confirm();
	}

	private wake(): void {
		for (const waiter of this.waiters) {
			if (this.all.length >= waiter.count) waiter.reached();
		}
	}
}
