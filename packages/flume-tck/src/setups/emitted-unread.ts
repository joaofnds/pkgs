import { Clock, Retention } from "@joaofnds/flume";

import { ContractFixture } from "../contract-fixture";
import { SHORTEST_WINDOW_SWEEP_PERIOD_MS } from "../sweep-period";
import { emitNumbered } from "./emit-numbered";

export interface EmittedUnread {
	readonly untilSweptAgain: () => Promise<void>;
}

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
): Promise<EmittedUnread> {
	const sweeps = fixture.holds.sweepRendezvous(1);
	const app = fixture.instance({ clock, sweeps });

	app.topic(fixture.topic, { retention });
	await app.start();
	await emitNumbered(app, fixture.topic, count);

	const begunBeforeEmitsEnded = sweeps.rounds;

	return {
		untilSweptAgain: () =>
			fixture.until(
				"a sweep that began after the emits ends",
				() =>
					sweeps.finished.items.some((round) => round > begunBeforeEmitsEnded),
				{ afterMs: 2 * SHORTEST_WINDOW_SWEEP_PERIOD_MS },
			),
	};
}
