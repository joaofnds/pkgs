import { Retention, Topic, TopicDeclaration } from "@joaofnds/flume";
import { labelPrintSubscription } from "../../src/test-support/label-print-subscription";

const HOUR_MS = 60 * 60 * 1000;

export function declaration(
	topic: Topic,
	namespace = "shipping",
	retention = Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
) {
	return {
		topics: [new TopicDeclaration({ topic, owner: "billing", retention })],
		subscriptions: [labelPrintSubscription({ topic, namespace })],
	};
}
