import { Subscription, SubscriptionAddress, TopologyEntry } from "../index";
import { FakeServer } from "../testing/fake-server";

export function recordSubscription(
	server: FakeServer,
	subscription: Subscription,
	entry: TopologyEntry = TopologyEntry.forSubscription(subscription, 0),
): void {
	server.createEntry(
		{
			kind: "subscription",
			subscription: new SubscriptionAddress(subscription),
		},
		entry.encode(),
	);
}
