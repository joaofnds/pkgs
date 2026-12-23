import {
	DeliveryMode,
	Retention,
	RetryPolicy,
	Subscription,
	Topic,
	TopicDeclaration,
} from "@joaofnds/flume";
import { RecordingHandler } from "@joaofnds/flume/testing";

const HOUR_MS = 60 * 60 * 1000;

export function declaration(
	topic: Topic,
	namespace = "shipping",
	retention = Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
) {
	return {
		topics: [new TopicDeclaration({ topic, owner: "billing", retention })],
		subscriptions: [
			new Subscription({
				topic,
				namespace,
				name: "label.print",
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 3 }),
				delivery: DeliveryMode.Competing,
			}),
		],
	};
}
