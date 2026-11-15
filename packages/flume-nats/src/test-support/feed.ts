export class Feed<T> implements AsyncIterable<T> {
	private readonly queue: T[] = [];
	private ended = false;
	private wake: () => void = () => {};

	push(item: T): void {
		this.queue.push(item);
		this.wake();
	}

	stop(): void {
		this.ended = true;
		this.wake();
	}

	async *[Symbol.asyncIterator](): AsyncIterator<T> {
		while (true) {
			const item = this.queue.shift();
			if (item !== undefined) {
				yield item;
			} else if (this.ended) {
				return;
			} else {
				await new Promise<void>((resolve) => {
					this.wake = resolve;
				});
			}
		}
	}
}
