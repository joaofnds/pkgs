import {
	DeliveryMode,
	Flume,
	type SubscriptionHealth,
	TopologyWriteRefusedError,
} from "../index";
import { FakeServer } from "../testing/fake-server";
import { Deployment } from "./deployment";
import { ordersWith } from "./orders-with";
import { subscribeToOrders } from "./subscribe-to-orders";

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

	const memoryFalls = server.state.failPositionCreatesWith(
		new TopologyWriteRefusedError("memory"),
	);
	const charge = subscribeToOrders(flume, "charge");
	const refresh = subscribeToOrders(flume, "refresh-cache", {
		delivery: DeliveryMode.Broadcast,
	});

	await flume.start();

	return { charge, refresh, memoryFalls };
}
