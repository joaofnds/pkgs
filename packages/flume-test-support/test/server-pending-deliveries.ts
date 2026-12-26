import { Topic } from "@joaofnds/flume";
import { SubscriptionAddress } from "@joaofnds/flume/adapter";
import { FakeServer } from "@joaofnds/flume/testing";

import { PendingDeliveries } from "../src/pending-deliveries";

export function serverPendingDeliveries(server: FakeServer): PendingDeliveries {
	return {
		count: async ({ topic, namespace, subscription, instanceId }) =>
			server.state.pendingDeliveries(
				new SubscriptionAddress({
					topic: new Topic(topic),
					namespace,
					name: subscription,
				}),
				instanceId,
			),
	};
}
