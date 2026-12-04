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
import { Broker } from "../ports/consumer";
import { Probe } from "../ports/probe";
import { Random } from "../ports/random";
import { LoggingProbe } from "../probe/logging-probe";
import { SystemRandom } from "../random/system-random";
import { Dispatcher, PublishOptions } from "./dispatcher";
import { Worker } from "./worker";
import { ConsumerEndPolicy } from "./worker-run";
import { SubscriptionHealth } from "./worker-subscription";

const INSTANCE_ID_BYTES = 8;

export interface SubscribeOptions {
	retry?: RetryPolicy;
	delivery?: DeliveryMode;
	retryDelay?: RetryDelayOptions;
	backoff?: DeliveryBackoff;
}

export class Flume {
	readonly namespace: string;
	readonly instanceId: string;
	private readonly dispatcher: Dispatcher;
	private readonly worker: Worker;

	constructor(props: {
		namespace: string;
		broker: Broker;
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

		this.namespace = props.namespace;
		this.instanceId = Array.from(random.bytes(INSTANCE_ID_BYTES), (byte) =>
			byte.toString(16).padStart(2, "0"),
		).join("");
		this.dispatcher = new Dispatcher(
			props.broker,
			codec,
			clock,
			random,
			probe,
			{
				producer: props.namespace,
				publishDeadlineMs: props.publishDeadlineMs,
			},
		);
		this.worker = new Worker(
			props.broker,
			codec,
			clock,
			random,
			probe,
			props.onConsumerEnded,
		);
		props.broker.attach({ id: this.instanceId, clock, random });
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
			throw new InvalidFlumeConfigurationError(
				`subscription.${option}`,
				"a supported option",
			);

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
