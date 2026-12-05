import { EventHandler } from "@joaofnds/flume";

export class HeldHandler implements EventHandler {
	running = 0;
	private readonly released = Promise.withResolvers<void>();

	async handle(): Promise<void> {
		this.running++;
		await this.released.promise;
	}

	release(): void {
		this.released.resolve();
	}
}
