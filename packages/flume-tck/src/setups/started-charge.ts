import { Flume, Retention } from "@joaofnds/flume";
import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";

export interface ChargeInstance {
	readonly app: Flume;
	readonly handler: CollectingHandler;
}

export async function startedCharge(
	fixture: ContractFixture,
	retention?: Retention,
): Promise<ChargeInstance> {
	const app = fixture.instance();
	const handler = fixture.handler();

	app.topic(fixture.topic, { retention });
	app.on({ topic: fixture.topic, subscription: "charge" }, handler);
	await app.start();

	return { app, handler };
}
