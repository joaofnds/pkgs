import {
	DeliveryMode,
	type EventHandler,
	RetryPolicy,
	Subscription,
	Topic,
} from "../index";
import { RecordingHandler } from "../testing/recording-handler";

export function billingSubscription({
	topic,
	name,
	handler = new RecordingHandler(),
}: {
	readonly topic: string;
	readonly name: string;
	readonly handler?: EventHandler;
}): Subscription {
	return new Subscription({
		topic: new Topic(topic),
		namespace: "billing",
		name,
		handler,
		retry: new RetryPolicy({ maxAttempts: 1 }),
		delivery: DeliveryMode.Competing,
	});
}
