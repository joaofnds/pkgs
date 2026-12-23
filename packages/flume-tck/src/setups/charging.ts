import { EventHandler, Flume, SubscriptionHealth } from "@joaofnds/flume";
import { MIN_LEASE_MS } from "@joaofnds/flume/testing";
import { ContractFixture } from "../contract-fixture";

export async function charging(
	fixture: ContractFixture,
	app: Flume,
	handler: EventHandler,
): Promise<SubscriptionHealth> {
	app.topic(fixture.topic);

	const charge = app.on(
		{ topic: fixture.topic, subscription: "charge" },
		handler,
		{
			leaseMs: MIN_LEASE_MS,
		},
	);

	await app.start();

	return charge;
}
