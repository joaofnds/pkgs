import {
	Subscription,
	SubscriptionAddress,
	SubscriptionEntry,
} from "../adapter";
import { FakeServer } from "../testing/fake-server";

export function recordSubscription(
	server: FakeServer,
	subscription: Subscription,
	entry: SubscriptionEntry = SubscriptionEntry.of(subscription, 0),
): void {
	server.state.createEntry(
		{
			kind: "subscription",
			subscription: new SubscriptionAddress(subscription),
		},
		entry.encode(),
	);
}
