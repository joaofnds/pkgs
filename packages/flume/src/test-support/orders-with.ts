import { SubscribeOptions } from "../application/subscribe-options";
import { Flume } from "../index";
import { subscribeToOrders } from "./subscribe-to-orders";

export function ordersWith(
	subscriptions: readonly string[],
	options: SubscribeOptions = {},
): (instance: Flume) => void {
	return (instance) => {
		instance.topic("orders");
		for (const name of subscriptions) {
			subscribeToOrders(instance, name, options);
		}
	};
}
