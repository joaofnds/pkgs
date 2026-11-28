import { validateAddressPart } from "../domain/address-part";
import { DeliveryMode } from "../domain/delivery-mode";
import { EventHandler } from "../domain/event-handler";
import { RetryPolicy } from "../domain/retry-policy";
import { StartFrom, Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { Clock } from "../ports/clock";
import { Bytes, Codec } from "../ports/codec";
import { Broker } from "../ports/consumer";
import { Probe } from "../ports/probe";
import { Dispatcher, PublishAdmission, PublishOptions } from "./dispatcher";
import { Worker } from "./worker";
import { ConsumerEndPolicy } from "./worker-run";
import { SubscriptionHealth } from "./worker-subscription";

const DEFAULT_MAX_ATTEMPTS = 5;

export interface SubscribeOptions {
	retry?: RetryPolicy;
	delivery?: DeliveryMode;
	startFrom?: StartFrom;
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
			props.broker,
			props.codec,
			props.clock,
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
		return this.worker.register(
			new Subscription({
				topic: new Topic(topic),
				namespace: this.namespace,
				name,
				handler,
				retry:
					options.retry ??
					new RetryPolicy({ maxAttempts: DEFAULT_MAX_ATTEMPTS }),
				delivery: options.delivery ?? DeliveryMode.Competing,
				startFrom: options.startFrom,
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
