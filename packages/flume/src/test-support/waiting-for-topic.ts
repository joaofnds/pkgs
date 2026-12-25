import {
	SubscriptionWait,
	TOPIC_NOT_DECLARED,
} from "../application/subscription-wait";
import { Subscription } from "../domain/subscription";

export function waitingForTopic(subscription: Subscription): SubscriptionWait {
	return { subscription, state: TOPIC_NOT_DECLARED };
}
