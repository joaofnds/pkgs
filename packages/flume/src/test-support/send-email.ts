import { Subscription } from "../adapter";
import {
	BillingSubscriptionProps,
	billingSubscription,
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
