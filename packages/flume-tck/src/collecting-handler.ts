import { Event, EventHandler } from "@joaofnds/flume";

import { Collector } from "./collector";

export class CollectingHandler implements EventHandler {
	constructor(
		readonly events: Collector<Event>,
		private readonly react: (event: Event) => Promise<void>,
	) {}

	get ids(): string[] {
		return this.events.items.map((event) => event.id);
	}

	get payloads(): unknown[] {
		return this.events.items.map((event) => event.payload);
	}

	get deliveryCounts(): number[] {
		return this.events.items.map((event) => event.deliveryCount);
	}

	async handle(event: Event): Promise<void> {
		this.events.add(event);
		await this.react(event);
	}
}
