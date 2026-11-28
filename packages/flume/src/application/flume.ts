import { validateAddressPart } from "../domain/address-part";
import { DeliveryMode } from "../domain/delivery-mode";
import {
	DeliveryBackoff,
	DeliveryExecutionOptions,
	RetryDelayOptions,
} from "../domain/delivery-settings";
import { EventHandler } from "../domain/event-handler";
import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { optionBag } from "../domain/option-bag";
import { ParkingRetryOptions } from "../domain/parking-retry";
import { DEFAULT_MAX_ATTEMPTS, RetryPolicy } from "../domain/retry-policy";
import { StartFrom, Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { ManifestSubscription } from "../domain/topology-manifest";
import { TopologyMismatchError } from "../domain/topology-mismatch-error";
import { Clock } from "../ports/clock";
import { Bytes, Codec } from "../ports/codec";
import { Broker } from "../ports/consumer";
import { Probe } from "../ports/probe";
import { RetryDelayTime } from "../ports/recovery/retry-delay-policy";
import { Dispatcher, PublishAdmission, PublishOptions } from "./dispatcher";
import { Worker } from "./worker";
import { ConsumerEndPolicy } from "./worker-run";
import { SubscriptionHealth } from "./worker-subscription";

export interface SubscribeOptions {
	readonly parkingRetry?: ParkingRetryOptions;
	retry?: RetryPolicy;
	delivery?: DeliveryMode;
	startFrom?: StartFrom;
	execution?: DeliveryExecutionOptions;
	retryDelay?: RetryDelayOptions;
	backoff?: DeliveryBackoff;
	hookRevision?: string;
}

export class Flume {
	readonly namespace: string;
	private readonly dispatcher: Dispatcher;
	private readonly worker: Worker;

	constructor(props: {
		namespace: string;
		broker: Broker;
		codec: Codec;
		clock: Clock;
		probe: Probe;
		admission?: PublishAdmission;
		onConsumerEnded?: ConsumerEndPolicy;
		retryTime?: RetryDelayTime;
	}) {
		validateAddressPart(props.namespace, "namespace");
		this.namespace = props.namespace;
		this.dispatcher = new Dispatcher(
			props.broker,
			props.codec,
			props.clock,
			props.probe,
			{ producer: props.namespace, admission: props.admission },
		);
		this.worker = new Worker(
			props.broker,
			props.codec,
			props.clock,
			props.probe,
			props.onConsumerEnded,
			props.retryTime,
		);
	}

	async emit(
		topic: string,
		payload: unknown,
		options?: PublishOptions,
	): Promise<void> {
		return this.dispatcher.dispatch(new Topic(topic), payload, options);
	}

	async emitEncoded(
		topic: string,
		payload: Bytes,
		options?: PublishOptions,
	): Promise<void> {
		return this.dispatcher.dispatchEncoded(new Topic(topic), payload, options);
	}

	on(
		member: ManifestSubscription,
		handler: EventHandler,
		options?: Pick<SubscribeOptions, "backoff" | "hookRevision">,
	): SubscriptionHealth;
	on(
		topic: string,
		name: string,
		handler: EventHandler,
		options?: SubscribeOptions,
	): SubscriptionHealth;
	on(
		topic: string | ManifestSubscription,
		nameOrHandler: string | EventHandler,
		handler?: EventHandler | Pick<SubscribeOptions, "backoff" | "hookRevision">,
		options: SubscribeOptions = {},
	): SubscriptionHealth {
		if (typeof topic !== "string") {
			if (
				!topic ||
				!(topic.topic instanceof Topic) ||
				!(topic.parking instanceof Topic) ||
				typeof topic.manifestRevision !== "string"
			)
				throw new InvalidFlumeConfigurationError(
					"subscription",
					"a resolved manifest member",
				);
			if (topic.namespace !== undefined && topic.namespace !== this.namespace)
				throw new TopologyMismatchError(
					"subscription.namespace",
					"the application namespace",
				);
			if (typeof nameOrHandler === "string")
				throw new InvalidFlumeConfigurationError(
					"subscription.handler",
					"an event handler",
				);
			const hooks = optionBag(handler, "subscription", [
				"backoff",
				"hookRevision",
			]) as Pick<SubscribeOptions, "backoff" | "hookRevision">;
			if (handler !== undefined && hooks.hookRevision !== topic.hookRevision)
				throw new TopologyMismatchError(
					"subscription.hookRevision",
					"the declared hook revision",
				);
			return this.worker.register(
				new Subscription({
					...topic,
					handler: nameOrHandler,
					backoff: hooks.backoff,
					retry: new RetryPolicy({ maxAttempts: topic.maxAttempts }),
				}),
			);
		}
		if (
			typeof nameOrHandler !== "string" ||
			typeof handler !== "object" ||
			handler === null ||
			!("handle" in handler)
		)
			throw new InvalidFlumeConfigurationError(
				"subscription",
				"a name and event handler",
			);
		const settings = optionBag(options, "subscription", [
			"retry",
			"delivery",
			"startFrom",
			"execution",
			"retryDelay",
			"parkingRetry",
			"backoff",
			"hookRevision",
		] satisfies (keyof SubscribeOptions)[]) as SubscribeOptions;
		return this.worker.register(
			new Subscription({
				topic: new Topic(topic),
				namespace: this.namespace,
				name: nameOrHandler,
				handler,
				retry:
					settings.retry === undefined
						? new RetryPolicy({ maxAttempts: DEFAULT_MAX_ATTEMPTS })
						: settings.retry,
				delivery:
					settings.delivery === undefined
						? DeliveryMode.Competing
						: settings.delivery,
				startFrom: settings.startFrom,
				hookRevision: settings.hookRevision,
				execution: settings.execution,
				retryDelay: settings.retryDelay,
				parkingRetry: settings.parkingRetry,
				backoff: settings.backoff,
			}),
		);
	}

	status() {
		return this.worker.status();
	}

	get ended() {
		return this.worker.ended;
	}

	start(): Promise<void> {
		return this.worker.start();
	}

	stop(): Promise<void> {
		return this.worker.stop();
	}
}
