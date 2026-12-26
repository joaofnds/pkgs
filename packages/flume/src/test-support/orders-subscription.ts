import { Subscription } from "../adapter";
import {
	billingSubscription,
	BillingSubscriptionProps,
} from "./billing-subscription";

export function ordersSubscription(
	name: string,
	terms: Omit<BillingSubscriptionProps, "topic" | "name"> = {},
): Subscription {
	return billingSubscription({ topic: "orders", name, ...terms });
}
