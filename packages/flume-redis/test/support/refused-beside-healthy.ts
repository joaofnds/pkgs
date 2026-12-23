import {
	Broker,
	DeliveredMessage,
	EventId,
	RunningConsumer,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { Declarer } from "@joaofnds/flume/testing";
import { redriveStreamKey, topicStreamKey } from "../../src/redis-keys";
import { declaration } from "./declaration";
import { OpenedBrokers } from "./opened-brokers";
import { uniqueTopic } from "./unique-topic";

export class RefusedBesideHealthy {
	readonly refusedSub: Subscription;
	readonly healthyKeys: readonly string[];
	private readonly broker: Broker;
	private readonly healthySub: Subscription;
	private readonly refusedConsumer: RunningConsumer;
	private readonly healthyConsumer: RunningConsumer;
	private readonly healthyDelivery: Promise<DeliveredMessage>;

	private constructor(props: {
		readonly broker: Broker;
		readonly refusedSub: Subscription;
		readonly refusedConsumer: RunningConsumer;
		readonly healthySub: Subscription;
		readonly healthyConsumer: RunningConsumer;
		readonly healthyDelivery: Promise<DeliveredMessage>;
	}) {
		this.broker = props.broker;
		this.refusedSub = props.refusedSub;
		this.refusedConsumer = props.refusedConsumer;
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
		url?: string,
	): Promise<RefusedBesideHealthy> {
		const { broker, sub: refusedSub } = await brokers.declare({ url });
		const healthy = declaration(uniqueTopic());
		const [healthySub] = healthy.subscriptions;

		await new Declarer(broker.topology).declare(healthy);

		const refusedConsumer = await brokers.consume(
			broker,
			refusedSub,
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

		return new RefusedBesideHealthy({
			broker,
			refusedSub,
			refusedConsumer,
			healthySub,
			healthyConsumer,
			healthyDelivery: delivered.promise,
		});
	}

	get refusedKey(): string {
		return topicStreamKey(this.refusedSub.topic);
	}

	get refusedEnd(): RunningConsumer["lifetime"]["terminal"] {
		return this.refusedConsumer.lifetime.terminal;
	}

	async publishToRefused(): Promise<void> {
		await this.publish(this.refusedSub.topic, 1);
	}

	async healthyReceives(): Promise<readonly [Uint8Array, string]> {
		await this.publish(this.healthySub.topic, 2);

		return [
			(await this.healthyDelivery).body,
			this.healthyConsumer.lifetime.state.status,
		];
	}

	private async publish(topic: Topic, body: number): Promise<void> {
		await this.broker.publish(
			topic,
			new Uint8Array([body]),
			new EventId({ producer: "billing", value: `e-${body}` }),
		);
	}
}
