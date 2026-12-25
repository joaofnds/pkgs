import { DeliveryMode, Topic } from "@joaofnds/flume";
import { RetryPolicy, Subscription } from "@joaofnds/flume/adapter";
import { RecordingHandler } from "@joaofnds/flume/testing";

export interface LabelPrintSettings {
	readonly topic?: Topic;
	readonly namespace?: string;
	readonly delivery?: DeliveryMode;
	readonly leaseMs?: number;
	readonly slots?: number;
}

export function labelPrintSubscription({
	topic = new Topic("orders"),
	namespace = "shipping",
	delivery = DeliveryMode.Competing,
	leaseMs,
	slots,
}: LabelPrintSettings = {}): Subscription {
	return new Subscription({
		topic,
		namespace,
		name: "label.print",
		handler: new RecordingHandler(),
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery,
		leaseMs,
		slots,
	});
}
