import { TopologyEntryAddress } from "../ports/topology-store";
import { ordersSubscription } from "./orders-subscription";

export function subscriptionAddress(name: string): TopologyEntryAddress {
	return {
		kind: "subscription",
		subscription: ordersSubscription(name),
	};
}
