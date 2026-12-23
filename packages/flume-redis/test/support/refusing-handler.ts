import { Event, EventHandler } from "@joaofnds/flume";

export class RefusingHandler implements EventHandler {
	readonly handled: unknown[] = [];

	constructor(private readonly refused: unknown) {}

	async handle({ payload }: Event): Promise<void> {
		if (payload === this.refused) throw new Error("handler failed");

		this.handled.push(payload);
	}
}
