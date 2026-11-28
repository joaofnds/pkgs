import { validateAddressPart } from "./address-part";
import { DeliveryMode, validateDeliveryMode } from "./delivery-mode";
import { EventHandler } from "./event-handler";
import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";
import { RetryPolicy } from "./retry-policy";
import { Topic } from "./topic";

export type StartFrom = "new" | "beginning";

export class Subscription {
	readonly topic: Topic;
	readonly namespace?: string;
	readonly name: string;
	readonly handler: EventHandler;
	readonly retry: RetryPolicy;
	readonly delivery: DeliveryMode;
	readonly startFrom: StartFrom;

	constructor(props: {
		topic: Topic;
		namespace?: string;
		name: string;
		handler: EventHandler;
		retry: RetryPolicy;
		delivery: DeliveryMode;
		startFrom?: StartFrom;
	}) {
		const {
			topic,
			namespace,
			name,
			handler,
			retry,
			delivery,
			startFrom = "new",
		} = props;
		validateAddressPart(name, "subscription.name");
		if (namespace !== undefined) {
			validateAddressPart(namespace, "subscription.namespace");
		}
		validateDeliveryMode(delivery);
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
		if (startFrom !== "new" && startFrom !== "beginning") {
			throw new InvalidFlumeConfigurationError(
				"subscription.startFrom",
				"new or beginning",
			);
		}
		this.topic = topic;
		this.namespace = namespace;
		this.name = name;
		this.handler = handler;
		this.retry = retry;
		this.delivery = delivery;
		this.startFrom = startFrom;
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
