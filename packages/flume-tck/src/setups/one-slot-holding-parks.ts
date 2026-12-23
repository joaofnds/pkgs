import { Clock, Event, Flume, RetryPolicy } from "@joaofnds/flume";
import { FakeProbe, MIN_LEASE_MS } from "@joaofnds/flume/testing";
import { Collector } from "../collector";
import { ContractFixture } from "../contract-fixture";
import { TimedHandler } from "../handlers/timed-handler";
import { TimedRun } from "../handlers/timed-run";
import { ParkHold } from "../park-hold";

export interface HeldParkInstance {
	readonly app: Flume;
	readonly runs: Collector<TimedRun>;
	readonly parks: ParkHold;
	readonly probe: FakeProbe;
}

export async function oneSlotHoldingParks(
	fixture: ContractFixture,
	{
		clock,
		maxAttempts,
		react,
	}: {
		readonly clock: Clock;
		readonly maxAttempts: number;
		readonly react: (event: Event) => Promise<void>;
	},
): Promise<HeldParkInstance> {
	const runs = fixture.collector<TimedRun>();
	const parks = fixture.holds.parks();
	const probe = new FakeProbe();
	const app = fixture.instance({ parks, probe });

	app.topic(fixture.topic);
	app.on(
		{ topic: fixture.topic, subscription: "charge" },
		new TimedHandler(clock, runs, react),
		{
			leaseMs: MIN_LEASE_MS,
			slots: 1,
			retry: new RetryPolicy({ maxAttempts }),
		},
	);
	await app.start();

	return { app, runs, parks, probe };
}
