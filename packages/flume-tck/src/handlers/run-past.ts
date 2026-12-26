import { Clock, Event } from "@joaofnds/flume";
import { elapsed } from "@joaofnds/flume-test-support";

import { Collector } from "../collector";

export function runPast(
	runMs: number,
	{
		clock,
		finished,
	}: { readonly clock: Clock; readonly finished: Collector<Event> },
): (event: Event) => Promise<void> {
	return async (event) => {
		await elapsed(runMs, clock);
		finished.add(event);
	};
}
