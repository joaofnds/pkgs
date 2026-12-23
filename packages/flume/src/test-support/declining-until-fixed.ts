import { type Event, type EventHandler } from "../index";

export class DecliningUntilFixed implements EventHandler {
	readonly runs: [string, number][] = [];
	private fixed = false;

	fix(): void {
		this.fixed = true;
	}

	async handle(event: Event): Promise<void> {
		this.runs.push([event.id, event.deliveryCount]);

		if (!this.fixed) throw new Error("the card is declined");
	}
}
