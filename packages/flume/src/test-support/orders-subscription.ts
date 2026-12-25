import { Subscription } from "../adapter";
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
