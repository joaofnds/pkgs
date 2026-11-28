import {
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";

export function parkingSubscription(topic: string) {
	return new Subscription({
		topic: new Topic(topic),
		namespace: "parking",
		name: "orders",
		delivery: DeliveryMode.Competing,
		retry: new RetryPolicy({ maxAttempts: 5 }),
		execution: { handlerDeadlineMs: 1000, slots: 1 },
		parkingRetry: {
			maxAttempts: 1,
			initialMs: 100,
			maximumMs: 100,
			episodeTimeoutMs: 60000,
			attemptTimeoutMs: 500,
			maxPending: 2,
		},
		handler: { async handle() {} },
	});
}
