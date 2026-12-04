import { Event, EventHandler } from "@joaofnds/flume";
import { Collector } from "./collector";

export class CollectingHandler implements EventHandler {
	constructor(
		readonly events: Collector<Event>,
		private readonly react: (event: Event) => Promise<void>,
	) {}

	async handle(event: Event): Promise<void> {
		this.events.add(event);
		await this.react(event);
	}
}
