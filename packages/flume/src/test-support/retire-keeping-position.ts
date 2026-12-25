import { Subscription, SubscriptionEntry } from "../adapter";
import { FakeServer } from "../testing/fake-server";
import { recordSubscription } from "./record-subscription";

export function retireKeepingPosition(
	server: FakeServer,
	subscription: Subscription,
): void {
	server.createTopic(subscription.topic);
	server.createPosition(subscription, "new");
	recordSubscription(
		server,
		subscription,
		SubscriptionEntry.of(subscription, 0).retire(),
	);
}
