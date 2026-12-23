import { Event, EventHandler } from "@joaofnds/flume";

export class DecliningHandler implements EventHandler {
	private readonly declining = Promise.withResolvers<void>();

	constructor(private readonly declined: unknown) {}

	async handle({ payload }: Event): Promise<void> {
		if (payload !== this.declined) return;

		await this.declining.promise;
		throw new Error("charge declined");
	}

	decline(): void {
		this.declining.resolve();
	}
}
