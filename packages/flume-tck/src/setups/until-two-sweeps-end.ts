import { ContractFixture } from "../contract-fixture";
import { SHORTEST_WINDOW_SWEEP_PERIOD_MS } from "../sweep-period";
import { SweepTurns } from "../sweep-turns";

/** A sweep that is running when this is called may have read the topic before the case changed it, so only the second to end is known to have seen the change. */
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
