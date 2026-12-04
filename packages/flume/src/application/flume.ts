import { SystemClock } from "../clock/system-clock";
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
import { DEFAULT_MAX_ATTEMPTS, RetryPolicy } from "../domain/retry-policy";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { Clock } from "../ports/clock";
import { Bytes, Codec } from "../ports/codec";
import { Broker } from "../ports/consumer";
import { Probe } from "../ports/probe";
import { Random } from "../ports/random";
import { SystemRandom } from "../random/system-random";
import { Dispatcher, PublishOptions } from "./dispatcher";
import { Worker } from "./worker";
import { ConsumerEndPolicy } from "./worker-run";
import { SubscriptionHealth } from "./worker-subscription";

export interface SubscribeOptions {
	retry?: RetryPolicy;
	delivery?: DeliveryMode;
	execution?: DeliveryExecutionOptions;
	retryDelay?: RetryDelayOptions;
	backoff?: DeliveryBackoff;
}

export class Flume {
	readonly namespace: string;
	private readonly dispatcher: Dispatcher;
	private readonly worker: Worker;

	constructor(props: {
		namespace: string;
		broker: Broker;
		codec: Codec;
		clock?: Clock;
		random?: Random;
		probe: Probe;
		publishDeadlineMs?: number;
		onConsumerEnded?: ConsumerEndPolicy;
	}) {
		validateAddressPart(props.namespace, "namespace");
		const clock = props.clock ?? new SystemClock();
		const random = props.random ?? new SystemRandom();

		this.namespace = props.namespace;
		this.dispatcher = new Dispatcher(
			props.broker,
			props.codec,
			clock,
			random,
			props.probe,
			{
				producer: props.namespace,
				publishDeadlineMs: props.publishDeadlineMs,
			},
		);
		this.worker = new Worker(
			props.broker,
			props.codec,
			clock,
			random,
			props.probe,
			props.onConsumerEnded,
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
		topic: string,
		name: string,
		handler: EventHandler,
		options: SubscribeOptions = {},
	): SubscriptionHealth {
		if (
			typeof name !== "string" ||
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
			"execution",
			"retryDelay",
			"backoff",
		] satisfies (keyof SubscribeOptions)[]) as SubscribeOptions;
		return this.worker.register(
			new Subscription({
				topic: new Topic(topic),
				namespace: this.namespace,
				name,
				handler,
				retry:
					settings.retry === undefined
						? new RetryPolicy({ maxAttempts: DEFAULT_MAX_ATTEMPTS })
						: settings.retry,
				delivery:
					settings.delivery === undefined
						? DeliveryMode.Competing
						: settings.delivery,
				execution: settings.execution,
				retryDelay: settings.retryDelay,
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
