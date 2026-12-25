import { DeliveryMode, Retention, Topic } from "@joaofnds/flume";
import {
	RetryPolicy,
	Subscription,
	TopicDeclaration,
} from "@joaofnds/flume/adapter";
import { RecordingHandler } from "@joaofnds/flume/testing";

const HOUR_MS = 60 * 60 * 1000;

export function declaration(topic: Topic, slots?: number) {
	return {
		topics: [
			new TopicDeclaration({
				topic,
				owner: "billing",
				retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
			}),
		],
		subscriptions: [
			new Subscription({
				topic,
				namespace: "shipping",
				name: "label",
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 3 }),
				delivery: DeliveryMode.Competing,
				slots,
			}),
		],
	};
}
