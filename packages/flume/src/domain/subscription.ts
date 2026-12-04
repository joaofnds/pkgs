import { validateAddressPart } from "./address-part";
import { DeliveryMode, validateDeliveryMode } from "./delivery-mode";
import {
	DeliveryBackoff,
	RetryDelayOptions,
	RetryDelaySettings,
} from "./delivery-settings";
import { EventHandler } from "./event-handler";
import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";
import { RetryPolicy } from "./retry-policy";
import { Topic } from "./topic";

export class Subscription {
	readonly topic: Topic;
	readonly namespace?: string;
	readonly name: string;
	readonly handler: EventHandler;
	readonly retryDelay: RetryDelaySettings;
	readonly backoff?: DeliveryBackoff;
	readonly retry: RetryPolicy;
	readonly delivery: DeliveryMode;

	constructor(props: {
		topic: Topic;
		namespace?: string;
		name: string;
		handler: EventHandler;
		retryDelay?: RetryDelayOptions;
		backoff?: DeliveryBackoff;
		retry: RetryPolicy;
		delivery: DeliveryMode;
	}) {
		const { topic, namespace, name, handler, retry, delivery } = props;
		validateAddressPart(name, "subscription.name");
		if (namespace !== undefined) {
			validateAddressPart(namespace, "subscription.namespace");
		}
		validateDeliveryMode(delivery, "subscription.delivery");
		if (!(retry instanceof RetryPolicy))
			throw new InvalidFlumeConfigurationError(
				"subscription.retry",
				"a RetryPolicy",
			);
		if (
			typeof handler !== "object" ||
			handler === null ||
			typeof handler.handle !== "function"
		) {
			throw new InvalidFlumeConfigurationError(
				"subscription.handler",
				"an object with a handle method",
			);
		}
		this.retryDelay = new RetryDelaySettings(props.retryDelay);
		const backoff = props.backoff;
		if (backoff !== undefined && typeof backoff !== "function")
			throw new InvalidFlumeConfigurationError(
				"subscription.backoff",
				"a synchronous function",
			);
		this.backoff = backoff;
		this.topic = topic;
		this.namespace = namespace;
		this.name = name;
		this.handler = handler;
		this.retry = retry;
		this.delivery = delivery;
		Object.freeze(this);
	}

	key(): string {
		return JSON.stringify([this.topic.key(), this.namespace, this.name]);
	}

	parkingTopic(instanceId?: string): Topic {
		if (this.topic.parking !== undefined) {
			throw new InvalidFlumeConfigurationError(
				"subscription.topic",
				"a live topic when deriving parking",
			);
		}
		return new Topic(this.topic.name, {
			namespace: this.namespace,
			subscription: this.name,
			delivery: this.delivery,
			instanceId,
		});
	}
}
