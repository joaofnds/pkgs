import { ContractFixture } from "../contract-fixture";
import { SHORTEST_WINDOW_SWEEP_PERIOD_MS } from "../sweep-period";
import { SweepTurns } from "../sweep-turns";

/** The first to end may have read the topic before the case changed it. */
export function untilTwoSweepsEnd(
	fixture: ContractFixture,
	turns: SweepTurns,
): Promise<void> {
	const ended = turns.of(fixture.topic);

	return fixture.until(
		"two more sweeps of the topic end",
		() => turns.of(fixture.topic) >= ended + 2,
		{ afterMs: 2 * SHORTEST_WINDOW_SWEEP_PERIOD_MS },
	);
}
