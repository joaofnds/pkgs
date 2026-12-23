import { Subscription, TopologyEntry } from "../index";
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
		TopologyEntry.forSubscription(subscription, 0).retire(),
	);
}
