import { Subscription } from "../index";
import { billingSubscription } from "./billing-subscription";

export function jobsSubscription(name: string): Subscription {
	return billingSubscription({ topic: "jobs", name });
}
