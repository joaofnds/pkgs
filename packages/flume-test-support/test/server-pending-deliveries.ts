import { SubscriptionAddress, Topic } from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";
import { PendingDeliveries } from "../src/pending-deliveries";

/** Reads what the fake server holds pending, as an adapter's test reads its broker's. */
export function serverPendingDeliveries(server: FakeServer): PendingDeliveries {
	return {
		count: async ({ topic, namespace, subscription, instanceId }) =>
			server.pendingDeliveries(
				new SubscriptionAddress({
					topic: new Topic(topic),
					namespace,
					name: subscription,
				}),
				instanceId,
			),
	};
}
