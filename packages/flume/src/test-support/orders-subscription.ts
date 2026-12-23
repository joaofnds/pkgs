import { Subscription } from "../index";
import {
	BillingSubscriptionProps,
	billingSubscription,
} from "./billing-subscription";

export function ordersSubscription(
	name: string,
	terms: Omit<BillingSubscriptionProps, "topic" | "name"> = {},
): Subscription {
	return billingSubscription({ topic: "orders", name, ...terms });
}
