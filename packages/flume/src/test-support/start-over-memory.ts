import {
	DeliveryMode,
	Flume,
	type SubscriptionHealth,
	TopologyWriteRefusedError,
} from "../index";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { Deployment } from "./deployment";
import { ordersWith } from "./orders-with";

export async function startOverMemory({
	server,
	deployment,
	flume,
}: {
	readonly server: FakeServer;
	readonly deployment: Deployment;
	readonly flume: Flume;
}): Promise<{
	readonly charge: SubscriptionHealth;
	readonly refresh: SubscriptionHealth;
	readonly memoryFalls: () => void;
}> {
	await deployment.startedAndStopped(ordersWith(["charge"]));

	const memoryFalls = server.failPositionCreatesWith(
		new TopologyWriteRefusedError("memory"),
	);
	const charge = flume.on(
		{ topic: "orders", subscription: "charge" },
		new RecordingHandler(),
	);
	const refresh = flume.on(
		{ topic: "orders", subscription: "refresh-cache" },
		new RecordingHandler(),
		{
			delivery: DeliveryMode.Broadcast,
		},
	);

	await flume.start();

	return { charge, refresh, memoryFalls };
}
