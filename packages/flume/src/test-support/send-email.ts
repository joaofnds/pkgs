import { Subscription } from "../adapter";
import {
	billingSubscription,
	BillingSubscriptionProps,
} from "./billing-subscription";

export function sendEmail(
	terms: Partial<Omit<BillingSubscriptionProps, "topic">> = {},
): Subscription {
	return billingSubscription({
		topic: "user.created",
		name: "send-email",
		maxAttempts: 5,
		...terms,
	});
}
