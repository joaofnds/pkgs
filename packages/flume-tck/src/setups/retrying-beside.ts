import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";

import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";
import { fails } from "../handlers/fails";

export async function retryingBeside(
	fixture: ContractFixture,
): Promise<CollectingHandler> {
	const app = fixture.instance();
	const handler = fixture.handler(fails);

	app.topic(fixture.topic);
	app.on(fixture.subscription("beside"), handler, {
		leaseMs: MIN_LEASE_MS,
	});
	await app.start();

	return handler;
}
