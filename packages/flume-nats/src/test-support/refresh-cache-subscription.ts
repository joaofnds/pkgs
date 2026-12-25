import { DeliveryMode, Topic } from "@joaofnds/flume";
import { RetryPolicy, Subscription } from "@joaofnds/flume/adapter";
import { RecordingHandler } from "@joaofnds/flume/testing";

export function refreshCacheSubscription(delivery: DeliveryMode): Subscription {
	return new Subscription({
		topic: new Topic("orders"),
		namespace: "billing.eu",
		name: "refresh-cache",
		handler: new RecordingHandler(),
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery,
	});
}
