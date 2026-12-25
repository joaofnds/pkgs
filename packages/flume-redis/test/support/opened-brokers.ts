import {
	Broker,
	Clock,
	DeliveredMessage,
	EventId,
	FlumeInstance,
	Random,
	RunningConsumer,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import {
	consumerTerms,
	createFlumeInstance,
	Declarer,
} from "@joaofnds/flume/testing";
import { runThenCleanUp } from "@joaofnds/flume-test-support";
import { redisBroker } from "../../src/redis-broker";
import { RedisBrokerOptions } from "../../src/redis-broker-options";
import { brokerUrl } from "../broker-url";
import { declaration } from "./declaration";
import { uniqueTopic } from "./unique-topic";

export interface BrokerSetup extends Partial<RedisBrokerOptions> {
	readonly instance?: FlumeInstance;
}

export interface SubscriptionSetup extends BrokerSetup {
	readonly topic?: Topic;
	readonly slots?: number;
}

export interface HoldSetup extends SubscriptionSetup {
	readonly removesAcknowledged?: boolean;
}

export interface DeclaredSubscription {
	readonly topic: Topic;
	readonly broker: Broker;
	readonly sub: Subscription;
}

export interface HeldMessage extends DeclaredSubscription {
	readonly consumer: RunningConsumer;
	readonly msg: DeliveredMessage;
}

interface AwaitedDelivery {
	readonly consumer: RunningConsumer;
	readonly delivered: Promise<DeliveredMessage>;
}

export class OpenedBrokers implements AsyncDisposable {
	private readonly brokers: Broker[] = [];
	private readonly consumers: RunningConsumer[] = [];

	constructor(
		private readonly sources: {
			readonly clock: Clock;
			readonly random: Random;
		},
	) {}

	build({
		instance = createFlumeInstance(this.sources),
		url = brokerUrl(),
		...options
	}: BrokerSetup = {}): Broker {
		const broker = redisBroker({ url, ...options })(instance);

		this.brokers.push(broker);

		return broker;
	}

	async connect(setup: BrokerSetup = {}): Promise<Broker> {
		const broker = this.build(setup);

		await broker.connect(new AbortController().signal);

		return broker;
	}

	async declare({
		topic = uniqueTopic(),
		slots,
		...setup
	}: SubscriptionSetup = {}): Promise<DeclaredSubscription> {
		const broker = await this.connect(setup);
		const declared = declaration(topic, slots);

		await new Declarer(broker.topology).declare(declared);

		return { topic, broker, sub: declared.subscriptions[0] };
	}

	async consume(
		broker: Broker,
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		{
			removesAcknowledged = false,
		}: Pick<HoldSetup, "removesAcknowledged"> = {},
	): Promise<RunningConsumer> {
		const consumer = await broker.prepare(
			sub,
			consumerTerms(sub, { removesAcknowledged }),
			deliver,
			new AbortController().signal,
		);

		this.consumers.push(consumer);
		await consumer.activate();

		return consumer;
	}

	async firstDelivery(
		broker: Broker,
		sub: Subscription,
	): Promise<DeliveredMessage> {
		const awaited = await this.awaitDelivery(broker, sub);

		return awaited.delivered;
	}

	async hold({
		removesAcknowledged,
		...setup
	}: HoldSetup = {}): Promise<HeldMessage> {
		const { topic, broker, sub } = await this.declare(setup);
		const { consumer, delivered } = await this.awaitDelivery(broker, sub, {
			removesAcknowledged,
		});

		await broker.publish(
			topic,
			new Uint8Array([1]),
			new EventId({ producer: "billing", value: "e-1" }),
		);

		return { topic, broker, sub, consumer, msg: await delivered };
	}

	async close(): Promise<void> {
		await runThenCleanUp(
			() => this.stopConsumers(),
			[() => this.closeBrokers()],
		);
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.close();
	}

	private async awaitDelivery(
		broker: Broker,
		sub: Subscription,
		options: Pick<HoldSetup, "removesAcknowledged"> = {},
	): Promise<AwaitedDelivery> {
		const delivered = Promise.withResolvers<DeliveredMessage>();
		const consumer = await this.consume(
			broker,
			sub,
			async (msg) => delivered.resolve(msg),
			options,
		);

		return { consumer, delivered: delivered.promise };
	}

	private async stopConsumers(): Promise<void> {
		await Promise.all(
			this.consumers.splice(0).map((consumer) => consumer.stop()),
		);
	}

	private async closeBrokers(): Promise<void> {
		await Promise.all(
			this.brokers
				.splice(0)
				.map((broker) => broker.close(new AbortController().signal)),
		);
	}
}
