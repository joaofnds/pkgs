import { EventId, SystemClock, SystemRandom, Topic } from "@joaofnds/flume";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";
import { Broker, RunningConsumer } from "@joaofnds/flume/adapter";
import { consume, Declarer } from "@joaofnds/flume/adapter/testing";

import { ReceivedDelivery } from "../../src/test-support/received-delivery";
import { RecordingBrokerProbe } from "../../src/test-support/recording-broker-probe";
import { declaration } from "./declaration";
import { OpenedBrokers } from "./opened-brokers";
import { uniqueTopic } from "./unique-topic";

const systemClock = new SystemClock();
const random = new SystemRandom();

export class ProxiedSubscription implements AsyncDisposable {
	readonly broker: Broker;
	readonly consumer: RunningConsumer;
	private readonly topic: Topic;
	private readonly publisher: Broker;
	private readonly opened: AsyncDisposableStack;
	private readonly probe: RecordingBrokerProbe;
	private readonly delivery: ReceivedDelivery;

	private constructor(props: {
		readonly broker: Broker;
		readonly consumer: RunningConsumer;
		readonly topic: Topic;
		readonly publisher: Broker;
		readonly opened: AsyncDisposableStack;
		readonly probe: RecordingBrokerProbe;
		readonly delivery: ReceivedDelivery;
	}) {
		this.broker = props.broker;
		this.consumer = props.consumer;
		this.topic = props.topic;
		this.publisher = props.publisher;
		this.opened = props.opened;
		this.probe = props.probe;
		this.delivery = props.delivery;
	}

	static async through(proxy: FaultProxy): Promise<ProxiedSubscription> {
		const topic = uniqueTopic();
		const declared = declaration(topic);
		const probe = new RecordingBrokerProbe();
		const delivery = new ReceivedDelivery();

		await using opening = new AsyncDisposableStack();
		const brokers = opening.use(
			new OpenedBrokers({ clock: systemClock, random }),
		);
		const publisher = await brokers.connect({
			probe: new RecordingBrokerProbe(),
		});
		const broker = await brokers.connect({ servers: [proxy.url], probe });
		await new Declarer(broker.topology).declare(declared);
		const consumer = opening.adopt(
			await consume(broker, declared.subscriptions[0], delivery.receive),
			(running) => running.stop(),
		);

		return new ProxiedSubscription({
			broker,
			consumer,
			topic,
			publisher,
			opened: opening.move(),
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

		const message = await this.delivery.message;

		return message.body;
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.opened.disposeAsync();
	}
}
