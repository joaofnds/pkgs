import { RetryPolicy, Subscription } from "../adapter";
import { DeliveryMode, Topic } from "../index";
import { RecordingHandler } from "../testing/recording-handler";

type SubscriptionProps = ConstructorParameters<typeof Subscription>[0];

export interface BillingSubscriptionProps extends Partial<
	Omit<SubscriptionProps, "topic" | "namespace" | "name" | "retry">
> {
	readonly topic: string;
	readonly name: string;
	readonly maxAttempts?: number;
}

export function billingSubscription({
	topic,
	name,
	handler = new RecordingHandler(),
	maxAttempts = 1,
	delivery = DeliveryMode.Competing,
	...terms
}: BillingSubscriptionProps): Subscription {
	return new Subscription({
		topic: new Topic(topic),
		namespace: "billing",
		name,
		handler,
		retry: new RetryPolicy({ maxAttempts }),
		delivery,
		...terms,
	});
}
