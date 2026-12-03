import { validateAddressPart } from "./address-part";
import { DeliveryMode, validateDeliveryMode } from "./delivery-mode";
import {
	DeliveryBackoff,
	DeliveryExecutionOptions,
	DeliveryExecutionSettings,
	RetryDelayOptions,
	RetryDelaySettings,
	resolveExecution,
	resolveRetryDelay,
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
	readonly execution: DeliveryExecutionSettings;
	readonly retryDelay: RetryDelaySettings;
	readonly hasRetryDelayOverride: boolean;
	readonly backoff?: DeliveryBackoff;
	readonly retry: RetryPolicy;
	readonly delivery: DeliveryMode;

	constructor(props: {
		topic: Topic;
		namespace?: string;
		name: string;
		handler: EventHandler;
		execution?: DeliveryExecutionOptions;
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
		validateDeliveryMode(delivery);
		const handle =
			typeof handler === "object" && handler !== null
				? handler.handle
				: undefined;
		if (typeof handle !== "function") {
			throw new InvalidFlumeConfigurationError(
				"subscription.handler",
				"an object with a handle method",
			);
		}
		this.execution = resolveExecution(props.execution, delivery);
		this.retryDelay = resolveRetryDelay(props.retryDelay);
		this.hasRetryDelayOverride = Object.values(this.retryDelay.source).includes(
			"override",
		);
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
		this.handler = Object.freeze({
			handle: (event, context) =>
				Reflect.apply(handle, handler, [event, context]),
		} satisfies EventHandler);
		this.retry = Object.freeze(
			new RetryPolicy({ maxAttempts: retry?.maxAttempts }),
		);
		this.delivery = delivery;
		Object.freeze(this);
	}

	key(): string {
		return JSON.stringify([
			this.topic.key(),
			this.namespace,
			this.name,
			this.delivery,
		]);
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
