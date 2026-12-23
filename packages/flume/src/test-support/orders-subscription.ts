import { DeliveryMode, RetryPolicy, Subscription, Topic } from "../index";
import { RecordingHandler } from "../testing/recording-handler";

export function ordersSubscription(
	name: string,
	options: {
		topic?: Topic;
		delivery?: DeliveryMode;
		slots?: number;
		leaseMs?: number;
		maxAttempts?: number;
	} = {},
): Subscription {
	return new Subscription({
		topic: options.topic ?? new Topic("orders"),
		namespace: "billing",
		name,
		handler: new RecordingHandler(),
		retry: new RetryPolicy({ maxAttempts: options.maxAttempts ?? 1 }),
		delivery: options.delivery ?? DeliveryMode.Competing,
		slots: options.slots,
		leaseMs: options.leaseMs,
	});
}
