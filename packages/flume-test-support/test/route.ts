import {
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";

export function route(
	topic = "orders",
	name = "charge",
	delivery: DeliveryMode = DeliveryMode.Competing,
): Subscription {
	return new Subscription({
		topic: new Topic(topic),
		namespace: "ns",
		name,
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 1 }),
		delivery,
	});
}
