import { SubscribeOptions } from "../application/subscribe-options";
import { Flume, type SubscriptionHealth } from "../index";
import { subscribeToOrders } from "./subscribe-to-orders";

export function registerCharge(
	instance: Flume,
	options: SubscribeOptions = {},
): SubscriptionHealth {
	instance.topic("orders");

	return subscribeToOrders(instance, "charge", options);
}
