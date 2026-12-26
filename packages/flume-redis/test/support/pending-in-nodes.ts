import { SubscriptionAddress } from "@joaofnds/flume/adapter";

import { topicStreamKey } from "../../src/redis-keys";
import { chargeOf } from "./charge-of";
import { InspectedServer } from "./inspected-server";
import { NodeSize, storeInNodes } from "./store-in-nodes";
import { uniqueTopic } from "./unique-topic";

export async function pendingInNodes(
	server: InspectedServer,
	nodeSize: NodeSize,
	count: number,
): Promise<SubscriptionAddress> {
	const charge = chargeOf(uniqueTopic());
	const group = server.groupOf(charge);

	await storeInNodes(server.client, nodeSize, {
		stream: topicStreamKey(charge.topic),
		count,
	});
	await group.create();
	await group.read(count);

	return charge;
}
