export interface ConsumerHandle {
	stop(): Promise<void> | void;
	readonly stream: string;
	readonly group: string;
	readonly broadcast: boolean;
	throughputPerSecond(): number;
}

export class ConsumerRegistry<T extends ConsumerHandle = ConsumerHandle> {
	private readonly handles = new Map<T, () => Promise<void>>();
	private readonly closing = new Set<Promise<void>>();

	get size(): number {
		return this.handles.size;
	}

	add(handle: T): () => Promise<void> {
		let closing: Promise<void> | undefined;
		const stop = (): Promise<void> => {
			if (closing) return closing;

			this.handles.delete(handle);
			const barrier = Promise.withResolvers<void>();
			closing = barrier.promise;
			this.closing.add(closing);
			try {
				barrier.resolve(Promise.resolve(handle.stop()));
			} catch (error) {
				barrier.reject(error);
			}
			const remove = () => this.closing.delete(barrier.promise);
			void closing.then(remove, remove);
			return closing;
		};
		this.handles.set(handle, stop);
		return stop;
	}

	stop(handle: T): void {
		this.handles.get(handle)?.();
	}

	async stopAll(): Promise<void> {
		for (const stop of this.handles.values()) stop();
		const results = await Promise.allSettled(this.closing);
		const failures = results.flatMap((result) =>
			result.status === "rejected" ? [result.reason] : [],
		);
		if (failures.length)
			throw new AggregateError(failures, "Redis consumer shutdown failed");
	}

	[Symbol.iterator](): IterableIterator<T> {
		return this.handles.keys();
	}
}
