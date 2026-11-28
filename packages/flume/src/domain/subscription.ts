import { validateAddressPart } from "./address-part";
import { DeliveryMode, validateDeliveryMode } from "./delivery-mode";
import { EventHandler } from "./event-handler";
import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";
import { RetryPolicy } from "./retry-policy";
import { Topic } from "./topic";

export type StartFrom = "new" | "beginning";

export function validateStartFrom(
	value: unknown,
	field = "subscription.startFrom",
): asserts value is StartFrom {
	if (value !== "new" && value !== "beginning")
		throw new InvalidFlumeConfigurationError(field, "new or beginning");
}

export class Subscription {
	readonly topic: Topic;
	readonly manifestRevision?: string;
	readonly namespace?: string;
	readonly name: string;
	readonly handler: EventHandler;
	readonly hookRevision?: string;
	readonly instanceId?: string;
	readonly retry: RetryPolicy;
	readonly delivery: DeliveryMode;
	readonly startFrom: StartFrom;

	constructor(props: {
		manifestRevision?: string;
		topic: Topic;
		namespace?: string;
		name: string;
		handler: EventHandler;
		hookRevision?: string;
		instanceId?: string;
		retry: RetryPolicy;
		delivery: DeliveryMode;
		startFrom?: StartFrom;
	}) {
		const {
			manifestRevision,
			hookRevision,
			instanceId,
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
		validateStartFrom(startFrom);
		if (hookRevision !== undefined)
			validateAddressPart(hookRevision, "subscription.hookRevision");
		if (instanceId !== undefined) {
			validateAddressPart(instanceId, "subscription.instanceId");
			if (delivery !== DeliveryMode.Broadcast)
				throw new InvalidFlumeConfigurationError(
					"subscription.instanceId",
					"supplied only for broadcast membership",
				);
		}
		this.hookRevision = hookRevision;
		this.instanceId = instanceId;
		this.topic = topic;
		this.manifestRevision = manifestRevision;
		this.namespace = namespace;
		this.name = name;
		this.handler = handler;
		this.retry = Object.freeze(
			new RetryPolicy({ maxAttempts: retry.maxAttempts }),
		);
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
			this.instanceId,
		]);
	}

	parkingTopic(instanceId = this.instanceId): Topic {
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
