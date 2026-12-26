import { Clock } from "@joaofnds/flume";
import { elapsed } from "@joaofnds/flume-test-support";

import { LatencySummary, latencySummary } from "./latency-summary";
import { FleetControls, LoadFleet, WORKERS } from "./load-fleet";
import { BROADCAST_SUBSCRIPTION, SHARED_SUBSCRIPTIONS } from "./subscriptions";

export interface SteadyLoadControls extends FleetControls {
	readonly eventsPerSecond: number;
	readonly forMs: number;
}

export interface SteadyLoadReport {
	readonly events: number;
	readonly handled: number;
	readonly emitMs: LatencySummary;
	readonly deliveredMs: LatencySummary;
}

/** Offers events at a fixed rate whether or not the broker keeps up, and times each from the moment it was due. */
export function steadyLoad(
	controls: SteadyLoadControls,
): Promise<SteadyLoadReport> {
	return LoadFleet.run(controls, async (fleet) => {
		await fleet.startWorkers([...SHARED_SUBSCRIPTIONS, BROADCAST_SUBSCRIPTION]);

		const emits: Promise<readonly unknown[]>[] = [];

		for await (const dueAtMs of dueTimes(controls)) {
			emits.push(fleet.emit(dueAtMs));
		}

		await fleet.confirmed(emits);
		await fleet.untilHandled(
			emits.length * (SHARED_SUBSCRIPTIONS.length + WORKERS),
		);
		await fleet.untilNothingRepeats();

		return {
			events: emits.length,
			handled: fleet.handled,
			emitMs: latencySummary(fleet.emitMs),
			deliveredMs: latencySummary(fleet.deliveredMs),
		};
	});
}

async function* dueTimes({
	clock,
	eventsPerSecond,
	forMs,
}: {
	readonly clock: Clock;
	readonly eventsPerSecond: number;
	readonly forMs: number;
}): AsyncGenerator<number> {
	const startedAtMs = clock.monotonicNow();
	const everyMs = 1_000 / eventsPerSecond;

	for (let afterMs = 0; afterMs < forMs; afterMs += everyMs) {
		const earlyMs = startedAtMs + afterMs - clock.monotonicNow();
		if (earlyMs > 0) await elapsed(earlyMs, clock);

		yield startedAtMs + afterMs;
	}
}
