import { FleetControls, LoadFleet } from "./load-fleet";
import { SHARED_SUBSCRIPTIONS } from "./subscriptions";

const EMITS_IN_FLIGHT = 100;

export interface BacklogDrainControls extends FleetControls {
	readonly events: number;
}

export interface BacklogDrainReport {
	readonly events: number;
	readonly handled: number;
	readonly drainedMs: number;
}

/** Drains events that arrived while no worker ran. */
export function backlogDrain(
	controls: BacklogDrainControls,
): Promise<BacklogDrainReport> {
	const { clock, events } = controls;

	return LoadFleet.run(controls, async (fleet) => {
		await fleet.startWorkers(SHARED_SUBSCRIPTIONS);
		await fleet.stopWorkers();
		await emitAll(fleet, controls);

		const startedAtMs = clock.monotonicNow();

		await fleet.startWorkers(SHARED_SUBSCRIPTIONS);
		await fleet.untilHandled(events * SHARED_SUBSCRIPTIONS.length);

		const drainedMs = Math.round(clock.monotonicNow() - startedAtMs);

		await fleet.untilNothingRepeats();

		return { events, handled: fleet.handled, drainedMs };
	});
}

async function emitAll(
	fleet: LoadFleet,
	{ clock, events }: BacklogDrainControls,
): Promise<void> {
	for (let sent = 0; sent < events; sent += EMITS_IN_FLIGHT) {
		const count = Math.min(EMITS_IN_FLIGHT, events - sent);

		await fleet.confirmed(
			Array.from({ length: count }, () => fleet.emit(clock.monotonicNow())),
		);
	}
}
