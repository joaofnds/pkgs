import { EventHandler, PermanentFailure } from "@joaofnds/flume";

export class GatedParkingHandler implements EventHandler {
	private readonly running = Promise.withResolvers<void>();
	private readonly failing = Promise.withResolvers<void>();

	readonly held: Promise<void> = this.running.promise;

	async handle(): Promise<void> {
		this.running.resolve();
		await this.failing.promise;
		throw new PermanentFailure("the order cannot be charged");
	}

	fail(): void {
		this.failing.resolve();
	}
}
