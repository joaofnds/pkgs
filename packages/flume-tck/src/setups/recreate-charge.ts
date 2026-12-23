import { Flume, SubscriptionHealth } from "@joaofnds/flume";
import { ContractFixture } from "../contract-fixture";
import { InstanceOptions } from "../drivers/case-instances";
import { SHORTEST_WINDOW } from "../shortest-retention";

export interface RecreatedCharge {
	readonly app: Flume;
	readonly charge: SubscriptionHealth;
}

export async function recreateCharge(
	fixture: ContractFixture,
	options?: InstanceOptions,
): Promise<RecreatedCharge> {
	const app = fixture.instance(options);

	app.topic(fixture.topic, { retention: SHORTEST_WINDOW });

	const charge = app.on(
		{ topic: fixture.topic, subscription: "charge" },
		fixture.handler(),
	);

	await app.declare({
		recreate: [{ topic: fixture.topic, subscription: "charge" }],
	});

	return { app, charge };
}
