import { Clock, Retention } from "@joaofnds/flume";
import { ContractFixture } from "../contract-fixture";
import { LONGEST_SWEEP_PERIOD_MS } from "../sweep-period";
import { emitNumbered } from "./emit-numbered";

/** Emits `count` events to a topic no subscription reads, from an instance on `clock`. Returns a wait that ends once a sweep of the topic that began after the emits has ended. */
export async function emittedUnread(
	fixture: ContractFixture,
	{
		retention,
		count,
		clock,
	}: {
		readonly retention: Retention;
		readonly count: number;
		readonly clock?: Clock;
	},
): Promise<() => Promise<void>> {
	const sweeps = fixture.holds.sweepRendezvous(1);
	const app = fixture.instance({ clock, sweeps });

	app.topic(fixture.topic, { retention });
	await app.start();
	await emitNumbered(app, fixture.topic, count);
	const begunBeforeEmitsEnded = sweeps.rounds;

	return () =>
		fixture.until(
			"a sweep that began after the emits ends",
			() =>
				sweeps.finished.items.some((round) => round > begunBeforeEmitsEnded),
			{ afterMs: 2 * LONGEST_SWEEP_PERIOD_MS },
		);
}
