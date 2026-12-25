import { Subscription, SubscriptionEntry } from "../adapter";
import { FakeServer } from "../testing/fake-server";

export function recordSubscription(
	server: FakeServer,
	subscription: Subscription,
	entry: SubscriptionEntry = SubscriptionEntry.of(subscription, 0),
): void {
	server.state.createEntry(
		{
			kind: "subscription",
			subscription: subscription.address,
		},
		entry.encode(),
	);
}
