import { Flume } from "@joaofnds/flume";
import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";
import { FakeProbe } from "@joaofnds/flume/testing";

import { Collector } from "../collector";
import { ContractFixture } from "../contract-fixture";
import { GatedHolder, HolderRun } from "../handlers/gated-holder";
import { HolderPause } from "../holder-pause";
import { oneSlotCharge } from "./one-slot-charge";

export interface ClaimedDelivery {
	readonly runs: Collector<HolderRun>;
	readonly pause: HolderPause;
	readonly paused: GatedHolder;
	readonly pausedProbe: FakeProbe;
	readonly claiming: GatedHolder;
	readonly claimingApp: Flume;
	readonly claimingProbe: FakeProbe;
}

export async function pausedWhileAnotherClaims(
	fixture: ContractFixture,
): Promise<ClaimedDelivery> {
	const runs = fixture.collector<HolderRun>();
	const pause = fixture.holds.pause();
	const paused = new GatedHolder("paused", runs, fixture.holds.gate());
	const pausedProbe = new FakeProbe();
	const pausedApp = fixture.instance({ pause, probe: pausedProbe });
	const claiming = new GatedHolder("claiming", runs, fixture.holds.gate());
	const claimingProbe = new FakeProbe();
	const claimingApp = fixture.instance({ probe: claimingProbe });

	oneSlotCharge(fixture, pausedApp, {
		handler: paused,
		leaseMs: MIN_LEASE_MS,
	});
	await pausedApp.start();
	await pausedApp.emit(fixture.topic, 1, { id: "order-1" });
	await fixture.until(
		"the paused holder runs the delivery",
		() => runs.items.length === 1,
	);

	oneSlotCharge(fixture, claimingApp, {
		handler: claiming,
		leaseMs: MIN_LEASE_MS,
	});
	await claimingApp.start();
	await fixture.until(
		"another instance claims the delivery once its lease ends",
		() => runs.items.length === 2,
		{ afterMs: MIN_LEASE_MS },
	);

	pause.resume();
	await fixture.until(
		"the paused holder's extensions are answered",
		() => pause.extensions.items.length > 0,
	);

	return {
		runs,
		pause,
		paused,
		pausedProbe,
		claiming,
		claimingApp,
		claimingProbe,
	};
}
