import { Clock, Event } from "@joaofnds/flume";
import { Collector } from "../collector";

export function runPast(
	runMs: number,
	{
		clock,
		finished,
	}: { readonly clock: Clock; readonly finished: Collector<Event> },
): (event: Event) => Promise<void> {
	return async (event) => {
		await new Promise<void>((done) => clock.after(runMs, done));
		finished.add(event);
	};
}
