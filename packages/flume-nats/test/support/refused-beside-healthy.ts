import { EventId, Topic } from "@joaofnds/flume";
import { Broker, RunningConsumer } from "@joaofnds/flume/adapter";
import { consume, Declarer } from "@joaofnds/flume/adapter/testing";

import { ReceivedDelivery } from "../../src/test-support/received-delivery";
import { declaration } from "./declaration";
import { uniqueTestTopic } from "./unique-test-topic";
import { uniqueTopic } from "./unique-topic";

export class RefusedBesideHealthy implements AsyncDisposable {
	readonly refusedStream: string;
	readonly refused: RunningConsumer;
	private readonly broker: Broker;
	private readonly healthy: RunningConsumer;
	private readonly healthyTopic: Topic;
	private readonly delivery: ReceivedDelivery;

	private constructor(props: {
		readonly broker: Broker;
		readonly refusedStream: string;
		readonly refused: RunningConsumer;
		readonly healthy: RunningConsumer;
		readonly healthyTopic: Topic;
		readonly delivery: ReceivedDelivery;
	}) {
		this.broker = props.broker;
		this.refusedStream = props.refusedStream;
		this.refused = props.refused;
		this.healthy = props.healthy;
		this.healthyTopic = props.healthyTopic;
		this.delivery = props.delivery;
	}

	static async through(broker: Broker): Promise<RefusedBesideHealthy> {
		const refusedTopic = uniqueTestTopic();
		const healthyTopic = uniqueTopic();
		const refused = declaration(refusedTopic.topic, "refused");
		const healthy = declaration(healthyTopic);
		const declarer = new Declarer(broker.topology);
		const delivery = new ReceivedDelivery();

		await declarer.declare(refused);
		await declarer.declare(healthy);

		return new RefusedBesideHealthy({
			broker,
			refusedStream: `flume__${refusedTopic.token}`,
			refused: await consume(broker, refused.subscriptions[0], async () => {}),
			healthy: await consume(
				broker,
				healthy.subscriptions[0],
				delivery.receive,
			),
			healthyTopic,
			delivery,
		});
	}

	async healthyReceives(): Promise<{
		readonly body: Uint8Array;
		readonly status: string;
	}> {
		await this.broker.publish(
			this.healthyTopic,
			new Uint8Array([2]),
			new EventId({ producer: "billing", value: "e-2" }),
		);

		const message = await this.delivery.message;

		return { body: message.body, status: this.healthy.lifetime.state.status };
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await Promise.all([this.refused.stop(), this.healthy.stop()]);
	}
}
