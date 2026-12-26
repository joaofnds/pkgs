import { Flume } from "@joaofnds/flume";
import { RetryPolicy } from "@joaofnds/flume/adapter";
import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";
import { FakeProbe } from "@joaofnds/flume/testing";

import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";

export async function stalledOnEveryRun(
	fixture: ContractFixture,
	{
		handler,
		maxAttempts,
		probe,
	}: {
		readonly handler: CollectingHandler;
		readonly maxAttempts: number;
		readonly probe?: FakeProbe;
	},
): Promise<Flume> {
	const app = fixture.instance({ pause: fixture.holds.pause(), probe });

	app.topic(fixture.topic);
	app.on(fixture.subscription("charge"), handler, {
		leaseMs: MIN_LEASE_MS,
		slots: 1,
		retry: new RetryPolicy({ maxAttempts }),
	});
	await app.start();

	return app;
}
