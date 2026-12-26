import { Clock, Event, EventHandler } from "@joaofnds/flume";

import { Collector } from "../collector";
import { TimedRun } from "./timed-run";

export class TimedHandler implements EventHandler {
	constructor(
		private readonly clock: Clock,
		private readonly runs: Collector<TimedRun>,
		private readonly react: (event: Event) => Promise<void>,
	) {}

	async handle(event: Event): Promise<void> {
		this.runs.add({
			eventId: event.id,
			deliveryCount: event.deliveryCount,
			startedAtMs: this.clock.monotonicNow(),
		});
		await this.react(event);
	}
}
