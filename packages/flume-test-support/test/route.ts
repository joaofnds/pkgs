import {
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { IdleHandler } from "../src/idle-handler";

export function route({
	topic = "orders",
	name = "charge",
	delivery = DeliveryMode.Competing,
}: {
	readonly topic?: string;
	readonly name?: string;
	readonly delivery?: DeliveryMode;
} = {}): Subscription {
	return new Subscription({
		topic: new Topic(topic),
		namespace: "ns",
		name,
		handler: new IdleHandler(),
		retry: new RetryPolicy({ maxAttempts: 1 }),
		delivery,
	});
}
