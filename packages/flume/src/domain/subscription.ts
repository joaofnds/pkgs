import { DeliveryMode, validateDeliveryMode } from "./delivery-mode";
import {
	DeliveryBackoff,
	RetryDelayOptions,
	RetryDelaySettings,
} from "./delivery-settings";
import { EventHandler } from "./event-handler";
import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";
import { validateName } from "./name";
import { ParkingAddress } from "./parking-address";
import { RetryPolicy } from "./retry-policy";
import { subscriptionKey } from "./subscription-address";
import {
	SubscriptionStart,
	validateSubscriptionStart,
} from "./subscription-start";
import { Topic } from "./topic";

export const MIN_LEASE_MS = 5_000;
export const MAX_LEASE_MS = 300_000;
export const DEFAULT_LEASE_MS = 30_000;
export const DEFAULT_SLOTS = 4;

export class Subscription {
	readonly topic: Topic;
	readonly namespace: string;
	readonly name: string;
	readonly handler: EventHandler;
	readonly retryDelay: RetryDelaySettings;
	readonly backoff?: DeliveryBackoff;
	readonly retry: RetryPolicy;
	readonly delivery: DeliveryMode;
	readonly from: SubscriptionStart;
	readonly leaseMs = DEFAULT_LEASE_MS;
	readonly slots: number;

	constructor(props: {
		topic: Topic;
		namespace: string;
		name: string;
		handler: EventHandler;
		retryDelay?: RetryDelayOptions;
		backoff?: DeliveryBackoff;
		retry: RetryPolicy;
		delivery: DeliveryMode;
		from?: SubscriptionStart;
		slots?: number;
	}) {
		const { topic, namespace, name, handler, retry, delivery } = props;
		validateName(name, "subscription");
		validateName(namespace, "namespace");
		validateDeliveryMode(delivery, "subscription.delivery");
		const from = props.from ?? "new";
		validateSubscriptionStart(from, "subscription.from");
		if (!(retry instanceof RetryPolicy))
			throw new InvalidFlumeConfigurationError({
				field: "subscription.retry",
				requirement: "a RetryPolicy",
			});
		if (
			typeof handler !== "object" ||
			handler === null ||
			typeof handler.handle !== "function"
		) {
			throw new InvalidFlumeConfigurationError({
				field: "subscription.handler",
				requirement: "an object with a handle method",
			});
		}
		const slots = props.slots ?? DEFAULT_SLOTS;
		if (!Number.isSafeInteger(slots) || slots < 1)
			throw new InvalidFlumeConfigurationError({
				field: "subscription.slots",
				requirement: "an integer of at least 1",
			});
		this.slots = slots;
		this.retryDelay = new RetryDelaySettings(props.retryDelay);
		const backoff = props.backoff;
		if (backoff !== undefined && typeof backoff !== "function")
			throw new InvalidFlumeConfigurationError({
				field: "subscription.backoff",
				requirement: "a synchronous function",
			});
		this.backoff = backoff;
		this.topic = topic;
		this.namespace = namespace;
		this.name = name;
		this.handler = handler;
		this.retry = retry;
		this.delivery = delivery;
		this.from = from;
		Object.freeze(this);
	}

	key(): string {
		return subscriptionKey(this);
	}

	parkingAddress(instanceId?: string): ParkingAddress {
		return new ParkingAddress({
			topic: this.topic,
			namespace: this.namespace,
			subscription: this.name,
			delivery: this.delivery,
			instanceId,
		});
	}
}

export function isLeaseMs(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= MIN_LEASE_MS &&
		value <= MAX_LEASE_MS
	);
}
