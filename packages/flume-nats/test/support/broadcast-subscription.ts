import {
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { RecordingHandler } from "@joaofnds/flume/testing";

export function broadcastSubscription(
	topic: Topic,
	leaseMs?: number,
): Subscription {
	return new Subscription({
		topic,
		namespace: "shipping",
		name: "label.print",
		handler: new RecordingHandler(),
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery: DeliveryMode.Broadcast,
		leaseMs,
	});
}
