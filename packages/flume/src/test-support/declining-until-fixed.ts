import { type Event, type EventHandler } from "../index";

export class DecliningUntilFixed implements EventHandler {
	readonly runs: [string, number][] = [];
	fixed = false;

	async handle(event: Event): Promise<void> {
		this.runs.push([event.id, event.deliveryCount]);
		if (!this.fixed) throw new Error("the card is declined");
	}
}
