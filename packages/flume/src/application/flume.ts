import { SystemClock } from "../clock/system-clock";
import { JsonCodec } from "../codec/json-codec";
import { DeliveryMode } from "../domain/delivery-mode";
import {
	DeliveryBackoff,
	RetryDelayOptions,
} from "../domain/delivery-settings";
import { EventHandler } from "../domain/event-handler";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { validateName } from "../domain/name";
import { Retention } from "../domain/retention";
import { DEFAULT_MAX_ATTEMPTS, RetryPolicy } from "../domain/retry-policy";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { Clock, MAX_TIMER_DELAY_MS } from "../ports/clock";
import { Bytes, Codec } from "../ports/codec";
import { Broker, BrokerFactory } from "../ports/consumer";
import { createFlumeInstance } from "../ports/flume-instance";
import { Probe } from "../ports/probe";
import { Random } from "../ports/random";
import { LoggingProbe } from "../probe/logging-probe";
import { SystemRandom } from "../random/system-random";
import { DeadlineExceededError } from "./deadline-exceeded-error";
import { Dispatcher, PublishOptions, publishDeadline } from "./dispatcher";
import { FlumeAlreadyStartedError } from "./flume-already-started-error";
import { StartRollbackFailedError } from "./start-rollback-failed-error";
import { StopFailedError } from "./stop-failed-error";
import { Worker } from "./worker";
import { ConsumerEndPolicy } from "./worker-run";
import { SubscriptionHealth } from "./worker-subscription";

export interface SubscribeOptions {
	readonly retry?: RetryPolicy;
	readonly delivery?: DeliveryMode;
	readonly retryDelay?: RetryDelayOptions;
	readonly backoff?: DeliveryBackoff;
	readonly slots?: number;
}

export interface StartOptions {
	readonly signal?: AbortSignal;
	readonly deadlineMs?: number;
}

export const DEFAULT_START_DEADLINE_MS = 30_000;
export const DEFAULT_STOP_DEADLINE_MS = 30_000;

export interface TopicOptions {
	readonly retention?: Retention;
}

export class Flume {
	readonly namespace: string;
	readonly instanceId: string;
	private readonly broker: Broker;
	private readonly clock: Clock;
	private readonly stopDeadlineMs: number;
	private readonly dispatcher: Dispatcher;
	private readonly worker: Worker;
	private readonly topics = new Map<string, TopicDeclaration>();
	private readonly subscriptions: Subscription[] = [];
	private starting?: Promise<void>;

	constructor(props: {
		namespace: string;
		broker: BrokerFactory;
		codec?: Codec;
		clock?: Clock;
		random?: Random;
		probe?: Probe;
		publishDeadlineMs?: number;
		stopDeadlineMs?: number;
		onConsumerEnded?: ConsumerEndPolicy;
	}) {
		validateName(props.namespace, "namespace");
		const codec = props.codec ?? new JsonCodec();
		const clock = props.clock ?? new SystemClock();
		const random = props.random ?? new SystemRandom();
		const probe = props.probe ?? new LoggingProbe();

		const publishDeadlineMs = publishDeadline(props.publishDeadlineMs);
		const { stopDeadlineMs = DEFAULT_STOP_DEADLINE_MS } = props;
		if (!isTimerDelay(stopDeadlineMs))
			throw new InvalidFlumeConfigurationError({
				field: "stopDeadlineMs",
				requirement: `an integer from 1 through ${MAX_TIMER_DELAY_MS} ms`,
			});
		if (typeof props.broker !== "function")
			throw new InvalidFlumeConfigurationError({
				field: "broker",
				requirement: "a function that builds the broker for an instance",
			});

		const instance = createFlumeInstance({ clock, random });
		const broker = props.broker(instance);

		this.namespace = props.namespace;
		this.instanceId = instance.id;
		this.broker = broker;
		this.clock = clock;
		this.stopDeadlineMs = stopDeadlineMs;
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

	topic(name: string, options: TopicOptions = {}): void {
		if (this.starting) throw new FlumeAlreadyStartedError();

		const { retention = Retention.DEFAULT, ...unsupported } = options;
		const [option] = Object.keys(unsupported);
		if (option !== undefined)
			throw new InvalidDeclarationError({
				field: `topic.${option}`,
				requirement: "a supported option",
			});

		const topic = new Topic(name);
		if (this.topics.has(topic.key()))
			throw new InvalidDeclarationError({
				field: "topic",
				requirement: `declared once per instance, and ${name} already is`,
			});

		this.topics.set(
			topic.key(),
			new TopicDeclaration({ topic, owner: this.namespace, retention }),
		);
	}

	on(
		topic: string,
		name: string,
		handler: EventHandler,
		options: SubscribeOptions = {},
	): SubscriptionHealth {
		if (this.starting) throw new FlumeAlreadyStartedError();

		const {
			retry = new RetryPolicy({ maxAttempts: DEFAULT_MAX_ATTEMPTS }),
			delivery = DeliveryMode.Competing,
			retryDelay,
			backoff,
			slots,
			...unsupported
		} = options;
		const [option] = Object.keys(unsupported);
		if (option !== undefined)
			throw new InvalidFlumeConfigurationError({
				field: `subscription.${option}`,
				requirement: "a supported option",
			});

		const subscription = new Subscription({
			topic: new Topic(topic),
			namespace: this.namespace,
			name,
			handler,
			retry,
			delivery,
			retryDelay,
			backoff,
			slots,
		});
		const health = this.worker.register(subscription);
		this.subscriptions.push(subscription);
		return health;
	}

	status() {
		return { connected: this.broker.connected, ...this.worker.status() };
	}

	get ended() {
		return this.worker.ended;
	}

	async start(options: StartOptions = {}): Promise<void> {
		if (this.starting) throw new FlumeAlreadyStartedError();

		const {
			signal,
			deadlineMs = DEFAULT_START_DEADLINE_MS,
			...unsupported
		} = options;
		const [option] = Object.keys(unsupported);
		if (option !== undefined)
			throw new InvalidFlumeConfigurationError({
				field: `start.${option}`,
				requirement: "a supported option",
			});
		if (!isTimerDelay(deadlineMs))
			throw new InvalidFlumeConfigurationError({
				field: "start.deadlineMs",
				requirement: `an integer from 1 through ${MAX_TIMER_DELAY_MS} ms`,
			});

		this.starting = this.runWithin(deadlineMs, signal);
		return this.starting;
	}

	async stop(): Promise<void> {
		const deadline = new AbortController();
		const cancel = this.clock.after(this.stopDeadlineMs, () =>
			deadline.abort(
				new DeadlineExceededError({
					operation: "stop",
					deadlineMs: this.stopDeadlineMs,
				}),
			),
		);

		try {
			await this.starting?.catch(() => {});
			const [worker] = await Promise.allSettled([this.worker.stop()]);
			const [close] = await Promise.allSettled([
				this.broker.close(deadline.signal),
			]);
			if (worker.status === "rejected" && close.status === "rejected")
				throw new StopFailedError({
					worker: worker.reason,
					close: close.reason,
				});
			if (worker.status === "rejected") throw worker.reason;
			if (close.status === "rejected") throw close.reason;
		} finally {
			cancel();
		}
	}

	private async runWithin(
		deadlineMs: number,
		caller: AbortSignal | undefined,
	): Promise<void> {
		const deadline = new AbortController();
		const cancel = this.clock.after(deadlineMs, () =>
			deadline.abort(
				new DeadlineExceededError({ operation: "start", deadlineMs }),
			),
		);
		const signal = caller
			? AbortSignal.any([caller, deadline.signal])
			: deadline.signal;

		try {
			await this.run(signal);
		} finally {
			cancel();
		}
	}

	private async run(signal: AbortSignal): Promise<void> {
		try {
			await this.broker.connect(signal);
			await this.broker.declare({
				topics: [...this.topics.values()],
				subscriptions: [...this.subscriptions],
			});
			await this.worker.start();
		} catch (failure) {
			await this.broker.close(signal).catch((rollback: unknown) => {
				throw new StartRollbackFailedError({ failure, rollback });
			});
			throw failure;
		}
	}
}

function isTimerDelay(ms: number): boolean {
	return Number.isSafeInteger(ms) && ms >= 1 && ms <= MAX_TIMER_DELAY_MS;
}
