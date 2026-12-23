import { DeliveryMode, RetryPolicy, Subscription, Topic } from "../index";
import { RecordingHandler } from "../testing/recording-handler";

export function jobsSubscription(name: string): Subscription {
	return new Subscription({
		topic: new Topic("jobs"),
		namespace: "billing",
		name,
		handler: new RecordingHandler(),
		retry: new RetryPolicy({ maxAttempts: 2 }),
		delivery: DeliveryMode.Competing,
	});
}
