import { DeliveryMode, Flume } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";
import { Gate } from "../gate";
import { SHORTEST_WINDOW } from "../shortest-retention";

export interface HoldingBroadcastInstance {
	readonly app: Flume;
	readonly probe: FakeProbe;
	readonly held: CollectingHandler;
}

export async function holdingBroadcastInstance(
	fixture: ContractFixture,
	gate: Gate,
): Promise<HoldingBroadcastInstance> {
	const probe = new FakeProbe();
	const app = fixture.instance({ probe });
	const held = fixture.handler(() => gate.passed);

	app.topic(fixture.topic, { retention: SHORTEST_WINDOW });
	app.on({ topic: fixture.topic, subscription: "refresh-cache" }, held, {
		delivery: DeliveryMode.Broadcast,
		slots: 1,
	});
	await app.start();

	return { app, probe, held };
}
