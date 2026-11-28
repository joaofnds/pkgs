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
import {
	ParkingRetryOptions,
	ParkingRetrySettings,
	resolveParkingRetry,
} from "./parking-retry";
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
	readonly execution: DeliveryExecutionSettings;
	readonly retryDelay: RetryDelaySettings;
	readonly parkingRetry: ParkingRetrySettings;
	readonly hasRetryDelayOverride: boolean;
	readonly backoff?: DeliveryBackoff;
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
		execution?: DeliveryExecutionOptions;
		retryDelay?: RetryDelayOptions;
		parkingRetry?: ParkingRetryOptions;
		backoff?: DeliveryBackoff;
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
		this.execution = resolveExecution(props.execution, delivery);
		this.retryDelay = resolveRetryDelay(props.retryDelay);
		this.parkingRetry = resolveParkingRetry(
			props.parkingRetry,
			"subscription.parkingRetry",
		);
		this.hasRetryDelayOverride = Object.values(this.retryDelay.source).includes(
			"override",
		);
		const backoff = props.backoff;
		if (hookRevision !== undefined && backoff === undefined)
			throw new InvalidFlumeConfigurationError(
				"subscription.backoff",
				"the synchronous hook identified by hookRevision",
			);
		if (
			backoff !== undefined &&
			(typeof backoff !== "function" || !hookRevision)
		)
			throw new InvalidFlumeConfigurationError(
				"subscription.backoff",
				"a synchronous function with an explicit hookRevision",
			);
		this.backoff = backoff;
		this.hookRevision = hookRevision;
		this.instanceId = instanceId;
		this.topic = topic;
		this.manifestRevision = manifestRevision;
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
