export interface ConsumerHandle {
	stop(): void;
	closed(): Promise<unknown>;
}

export class ConsumerRegistry {
	private readonly handles = new Set<ConsumerHandle>();
	private readonly stopped = new WeakSet<ConsumerHandle>();

	get size(): number {
		return this.handles.size;
	}

	add(handle: ConsumerHandle): void {
		this.handles.add(handle);
		void handle.closed().then(() => this.handles.delete(handle));
	}

	stop(handle: ConsumerHandle): void {
		if (!this.handles.delete(handle)) return;

		this.stopped.add(handle);
		handle.stop();
	}

	stopRequested(handle: ConsumerHandle): boolean {
		return this.stopped.has(handle);
	}

	stopAll(): void {
		for (const handle of [...this.handles]) this.stop(handle);
	}
}
