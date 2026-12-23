import {
	DeliveryMode,
	Flume,
	Retention,
	SubscriptionHealth,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";

export interface CacheInstance {
	readonly app: Flume;
	readonly probe: FakeProbe;
	readonly handler: CollectingHandler;
	readonly refresh: SubscriptionHealth;
}

export async function refreshingCache(
	fixture: ContractFixture,
	retention?: Retention,
): Promise<CacheInstance> {
	const probe = new FakeProbe();
	const app = fixture.instance({ probe });
	const handler = fixture.handler();

	app.topic(fixture.topic, { retention });

	const refresh = app.on(
		{ topic: fixture.topic, subscription: "refresh-cache" },
		handler,
		{
			delivery: DeliveryMode.Broadcast,
		},
	);

	await app.start();

	return { app, probe, handler, refresh };
}
