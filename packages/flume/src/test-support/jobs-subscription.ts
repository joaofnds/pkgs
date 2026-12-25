import { Subscription } from "../adapter";
import { billingSubscription } from "./billing-subscription";

export function jobsSubscription(name: string): Subscription {
	return billingSubscription({ topic: "jobs", name });
}
