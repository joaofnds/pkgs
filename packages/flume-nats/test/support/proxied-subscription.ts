import {
	Broker,
	EventId,
	RunningConsumer,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { consume, Declarer } from "@joaofnds/flume/testing";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";
import { ReceivedDelivery } from "../../src/test-support/received-delivery";
import { RecordingBrokerProbe } from "../../src/test-support/recording-broker-probe";
import { declaration } from "./declaration";
import { OpenedBrokers } from "./opened-brokers";
import { uniqueTestTopic } from "./unique-test-topic";

const systemClock = new SystemClock();
const random = new SystemRandom();

export class ProxiedSubscription implements AsyncDisposable {
	readonly broker: Broker;
	readonly consumer: RunningConsumer;
	private readonly topic: Topic;
	private readonly publisher: Broker;
	private readonly brokers: OpenedBrokers;
	private readonly probe: RecordingBrokerProbe;
	private readonly delivery: ReceivedDelivery;

	private constructor(props: {
		readonly broker: Broker;
		readonly consumer: RunningConsumer;
		readonly topic: Topic;
		readonly publisher: Broker;
		readonly brokers: OpenedBrokers;
		readonly probe: RecordingBrokerProbe;
		readonly delivery: ReceivedDelivery;
	}) {
		this.broker = props.broker;
		this.consumer = props.consumer;
		this.topic = props.topic;
		this.publisher = props.publisher;
		this.brokers = props.brokers;
		this.probe = props.probe;
		this.delivery = props.delivery;
	}

	static async through(proxy: FaultProxy): Promise<ProxiedSubscription> {
		const { topic } = uniqueTestTopic();
		const declared = declaration(topic);
		const brokers = new OpenedBrokers({ clock: systemClock, random });
		const probe = new RecordingBrokerProbe();
		const delivery = new ReceivedDelivery();
		const publisher = await brokers.connect({
			probe: new RecordingBrokerProbe(),
		});
		const broker = await brokers.connect({ servers: [proxy.url], probe });

		await new Declarer(broker.topology).declare(declared);

		return new ProxiedSubscription({
			broker,
			consumer: await consume(
				broker,
				declared.subscriptions[0],
				delivery.receive,
			),
			topic,
			publisher,
			brokers,
			probe,
			delivery,
		});
	}

	untilDisconnected(withinMs: number): Promise<void> {
		return pollUntil(
			"the broker reports a disconnect",
			() => this.probe.connectionEvents.includes("disconnected"),
			withinMs,
			systemClock,
		);
	}

	async publishAndReceive(): Promise<Uint8Array> {
		await this.publisher.publish(
			this.topic,
			new Uint8Array([2]),
			new EventId({ producer: "billing", value: "e-2" }),
		);

		return (await this.delivery.message).body;
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.consumer.stop();
		await this.brokers.close();
	}
}
