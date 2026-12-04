import { SystemClock } from "../clock/system-clock";
import { JsonCodec } from "../codec/json-codec";
import { DeliveryMode } from "../domain/delivery-mode";
import {
	DeliveryBackoff,
	RetryDelayOptions,
} from "../domain/delivery-settings";
import { EventHandler } from "../domain/event-handler";
import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { validateName } from "../domain/name";
import { DEFAULT_MAX_ATTEMPTS, RetryPolicy } from "../domain/retry-policy";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { Clock } from "../ports/clock";
import { Bytes, Codec } from "../ports/codec";
import { BrokerFactory } from "../ports/consumer";
import { createFlumeInstance } from "../ports/flume-instance";
import { Probe } from "../ports/probe";
import { Random } from "../ports/random";
import { LoggingProbe } from "../probe/logging-probe";
import { SystemRandom } from "../random/system-random";
import { Dispatcher, PublishOptions, publishDeadline } from "./dispatcher";
import { Worker } from "./worker";
import { ConsumerEndPolicy } from "./worker-run";
import { SubscriptionHealth } from "./worker-subscription";

export interface SubscribeOptions {
	readonly retry?: RetryPolicy;
	readonly delivery?: DeliveryMode;
	readonly retryDelay?: RetryDelayOptions;
	readonly backoff?: DeliveryBackoff;
}

export class Flume {
	readonly namespace: string;
	readonly instanceId: string;
	private readonly dispatcher: Dispatcher;
	private readonly worker: Worker;

	constructor(props: {
		namespace: string;
		broker: BrokerFactory;
		codec?: Codec;
		clock?: Clock;
		random?: Random;
		probe?: Probe;
		publishDeadlineMs?: number;
		onConsumerEnded?: ConsumerEndPolicy;
	}) {
		validateName(props.namespace, "namespace");
		const codec = props.codec ?? new JsonCodec();
		const clock = props.clock ?? new SystemClock();
		const random = props.random ?? new SystemRandom();
		const probe = props.probe ?? new LoggingProbe();

		const publishDeadlineMs = publishDeadline(props.publishDeadlineMs);
		if (typeof props.broker !== "function")
			throw new InvalidFlumeConfigurationError({
				field: "broker",
				requirement: "a function that builds the broker for an instance",
			});

		const instance = createFlumeInstance({ clock, random });
		const broker = props.broker(instance);

		this.namespace = props.namespace;
		this.instanceId = instance.id;
		this.dispatcher = new Dispatcher(broker, codec, clock, random, probe, {
			producer: props.namespace,
			publishDeadlineMs,
		});
		this.worker = new Worker(
			broker,
			codec,
			clock,
			random,
			probe,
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
		const {
			retry = new RetryPolicy({ maxAttempts: DEFAULT_MAX_ATTEMPTS }),
			delivery = DeliveryMode.Competing,
			retryDelay,
			backoff,
			...unsupported
		} = options;
		const [option] = Object.keys(unsupported);
		if (option !== undefined)
			throw new InvalidFlumeConfigurationError({
				field: `subscription.${option}`,
				requirement: "a supported option",
			});

		return this.worker.register(
			new Subscription({
				topic: new Topic(topic),
				namespace: this.namespace,
				name,
				handler,
				retry,
				delivery,
				retryDelay,
				backoff,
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
