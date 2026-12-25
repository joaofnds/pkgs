import { DeliveryMode, Retention, Topic } from "@joaofnds/flume";
import {
	RetryPolicy,
	Subscription,
	TopicDeclaration,
	TopologyEntryAddress,
} from "@joaofnds/flume/adapter";
import { DEFAULT_MAX_ATTEMPTS } from "@joaofnds/flume/adapter/testing";
import { RecordingHandler } from "@joaofnds/flume/testing";

export const NAMESPACE = "tck";

export interface SubscriptionOptions {
	readonly namespace?: string;
	readonly leaseMs?: number;
	readonly delivery?: DeliveryMode;
}

export class CaseNames {
	readonly topic: Topic;

	constructor(topic: string) {
		this.topic = new Topic(topic);
	}

	get topicDeclaration(): TopicDeclaration {
		return new TopicDeclaration({
			topic: this.topic,
			owner: NAMESPACE,
			retention: Retention.DEFAULT,
		});
	}

	get topicEntry(): TopologyEntryAddress {
		return { kind: "topic", topic: this.topic };
	}

	subscription(
		name: string,
		{
			namespace = NAMESPACE,
			leaseMs,
			delivery = DeliveryMode.Competing,
		}: SubscriptionOptions = {},
	): Subscription {
		return new Subscription({
			topic: this.topic,
			namespace,
			name,
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: DEFAULT_MAX_ATTEMPTS }),
			delivery,
			leaseMs,
		});
	}

	subscriptionEntry(
		name: string,
		options?: Pick<SubscriptionOptions, "namespace">,
	): TopologyEntryAddress {
		return {
			kind: "subscription",
			subscription: this.subscription(name, options),
		};
	}
}
