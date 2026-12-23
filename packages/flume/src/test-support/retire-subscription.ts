import { FakeServer } from "../testing/fake-server";
import { ordersSubscription } from "./orders-subscription";
import { retireEntry } from "./retire-entry";

export function retireSubscription(server: FakeServer, name: string): void {
	retireEntry(server, {
		kind: "subscription",
		subscription: ordersSubscription(name),
	});
}
