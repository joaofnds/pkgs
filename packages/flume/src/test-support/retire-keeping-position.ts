import { Subscription, SubscriptionEntry } from "../adapter";
import { FakeServer } from "../testing/fake-server";
import { recordSubscription } from "./record-subscription";

export function retireKeepingPosition(
	server: FakeServer,
	subscription: Subscription,
): void {
	server.state.createTopic(subscription.topic);
	server.state.createPosition(subscription, "new");
	recordSubscription(
		server,
		subscription,
		SubscriptionEntry.of(subscription, 0).retire(),
	);
}
