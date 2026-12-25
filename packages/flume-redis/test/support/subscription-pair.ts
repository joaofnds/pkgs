import { EventId, Topic } from "@joaofnds/flume";
import {
	Broker,
	DeliveredMessage,
	RunningConsumer,
	Subscription,
} from "@joaofnds/flume/adapter";
import { Declarer } from "@joaofnds/flume/adapter/testing";
import { redriveStreamKey, topicStreamKey } from "../../src/redis-keys";
import { declaration } from "./declaration";
import { OpenedBrokers, SubscriptionSetup } from "./opened-brokers";
import { uniqueTopic } from "./unique-topic";

interface ConsumerEvidence {
	readonly received: Uint8Array;
	readonly status: string;
}

type ConsumerEnd = Awaited<RunningConsumer["lifetime"]["terminal"]>;

export class SubscriptionPair {
	readonly troubledSub: Subscription;
	readonly healthyKeys: readonly string[];
	private readonly broker: Broker;
	private readonly healthySub: Subscription;
	private readonly troubledConsumer: RunningConsumer;
	private readonly healthyConsumer: RunningConsumer;
	private readonly healthyDelivery: Promise<DeliveredMessage>;

	private constructor(props: {
		readonly broker: Broker;
		readonly troubledSub: Subscription;
		readonly troubledConsumer: RunningConsumer;
		readonly healthySub: Subscription;
		readonly healthyConsumer: RunningConsumer;
		readonly healthyDelivery: Promise<DeliveredMessage>;
	}) {
		this.broker = props.broker;
		this.troubledSub = props.troubledSub;
		this.troubledConsumer = props.troubledConsumer;
		this.healthySub = props.healthySub;
		this.healthyConsumer = props.healthyConsumer;
		this.healthyDelivery = props.healthyDelivery;
		this.healthyKeys = [
			topicStreamKey(props.healthySub.topic),
			redriveStreamKey(props.healthySub),
		];
	}

	static async start(
		brokers: OpenedBrokers,
		setup: SubscriptionSetup = {},
	): Promise<SubscriptionPair> {
		const { broker, sub: troubledSub } = await brokers.declare(setup);
		const healthy = declaration(uniqueTopic());
		const [healthySub] = healthy.subscriptions;

		await new Declarer(broker.topology).declare(healthy);

		const troubledConsumer = await brokers.consume(
			broker,
			troubledSub,
			async (msg) => {
				await msg.ack();
			},
		);
		const delivered = Promise.withResolvers<DeliveredMessage>();
		const healthyConsumer = await brokers.consume(
			broker,
			healthySub,
			async (msg) => {
				await msg.ack();
				delivered.resolve(msg);
			},
		);

		return new SubscriptionPair({
			broker,
			troubledSub,
			troubledConsumer,
			healthySub,
			healthyConsumer,
			healthyDelivery: delivered.promise,
		});
	}

	get troubledKey(): string {
		return topicStreamKey(this.troubledSub.topic);
	}

	get troubledStatus(): string {
		return this.troubledConsumer.lifetime.state.status;
	}

	async ends(): Promise<{
		readonly troubled: ConsumerEnd;
		readonly healthy: ConsumerEvidence;
	}> {
		return {
			troubled: await this.troubledConsumer.lifetime.terminal,
			healthy: await this.healthyReceives(),
		};
	}

	async healthyReceives(): Promise<ConsumerEvidence> {
		await this.publish(this.healthySub.topic, 2);

		const message = await this.healthyDelivery;
		const received = message.body;

		return { received, status: this.healthyConsumer.lifetime.state.status };
	}

	async publishToTroubled(): Promise<void> {
		await this.publish(this.troubledSub.topic, 1);
	}

	private async publish(topic: Topic, body: number): Promise<void> {
		await this.broker.publish(
			topic,
			new Uint8Array([body]),
			new EventId({ producer: "billing", value: `e-${body}` }),
		);
	}
}
