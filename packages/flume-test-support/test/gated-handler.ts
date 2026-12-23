import { EventHandler } from "@joaofnds/flume";

export class GatedHandler implements EventHandler {
	private readonly entrance = Promise.withResolvers<void>();
	private readonly released = Promise.withResolvers<void>();

	constructor(private readonly failure?: Error) {}

	get entered(): Promise<void> {
		return this.entrance.promise;
	}

	async handle(): Promise<void> {
		this.entrance.resolve();
		await this.released.promise;

		if (this.failure) throw this.failure;
	}

	release(): void {
		this.released.resolve();
	}
}
