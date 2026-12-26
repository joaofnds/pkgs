import { Event, Flume } from "@joaofnds/flume";
import { RetryPolicy } from "@joaofnds/flume/adapter";
import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";
import { FakeProbe } from "@joaofnds/flume/testing";

import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";
import { ParkHold } from "../park-hold";

export interface HeldParkInstance {
	readonly app: Flume;
	readonly handler: CollectingHandler;
	readonly parks: ParkHold;
	readonly probe: FakeProbe;
}

export async function oneSlotHoldingParks(
	fixture: ContractFixture,
	{
		maxAttempts,
		react,
	}: {
		readonly maxAttempts: number;
		readonly react: (event: Event) => Promise<void>;
	},
): Promise<HeldParkInstance> {
	const handler = fixture.handler(react);
	const parks = fixture.holds.parks();
	const probe = new FakeProbe();
	const app = fixture.instance({ parks, probe });

	app.topic(fixture.topic);
	app.on(fixture.subscription("charge"), handler, {
		leaseMs: MIN_LEASE_MS,
		slots: 1,
		retry: new RetryPolicy({ maxAttempts }),
	});
	await app.start();

	return { app, handler, parks, probe };
}
