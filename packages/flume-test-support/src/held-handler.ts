import { EventHandler } from "@joaofnds/flume";

export class HeldHandler implements EventHandler, Disposable {
	private readonly released = Promise.withResolvers<void>();
	private started = 0;

	get running(): number {
		return this.started;
	}

	async handle(): Promise<void> {
		this.started += 1;
		await this.released.promise;
	}

	release(): void {
		this.released.resolve();
	}

	[Symbol.dispose](): void {
		this.release();
	}
}
