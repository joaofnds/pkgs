import { EventId, SystemClock, Topic } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import {
	Broker,
	DeliveredMessage,
	RunningConsumer,
} from "@joaofnds/flume/adapter";

import { RecordingBrokerProbe } from "../../src/test-support/recording-broker-probe";
import { OpenedBrokers } from "./opened-brokers";
import { RecordingDeliveries } from "./recording-deliveries";

export class ProxiedSubscription {
	readonly consumer: RunningConsumer;
	private readonly topic: Topic;
	private readonly broker: Broker;
	private readonly probe: RecordingBrokerProbe;
	private readonly deliveries: RecordingDeliveries;

	private constructor(props: {
		readonly consumer: RunningConsumer;
		readonly topic: Topic;
		readonly broker: Broker;
		readonly probe: RecordingBrokerProbe;
		readonly deliveries: RecordingDeliveries;
	}) {
		this.consumer = props.consumer;
		this.topic = props.topic;
		this.broker = props.broker;
		this.probe = props.probe;
		this.deliveries = props.deliveries;
	}

	static async start(
		brokers: OpenedBrokers,
		url: string,
	): Promise<ProxiedSubscription> {
		const probe = new RecordingBrokerProbe();
		const { topic, broker, sub } = await brokers.declare({ url, probe });
		const deliveries = new RecordingDeliveries();
		const consumer = await brokers.consume(broker, sub, deliveries.deliver);

		return new ProxiedSubscription({
			consumer,
			topic,
			broker,
			probe,
			deliveries,
		});
	}

	get status(): string {
		return this.consumer.lifetime.state.status;
	}

	async untilDisconnected(withinMs: number): Promise<void> {
		await pollUntil(
			"the broker reports a disconnect",
			() => this.probe.connectionEvents.includes("disconnected"),
			withinMs,
			new SystemClock(),
		);
	}

	async deliveredOnceConnected(): Promise<DeliveredMessage> {
		await pollUntil(
			"the broker reconnects",
			() => this.broker.connected,
			15_000,
			new SystemClock(),
		);
		await this.broker.publish(
			this.topic,
			new Uint8Array([2]),
			new EventId({ producer: "billing", value: "e-2" }),
		);
		await this.deliveries.untilCount(1);

		return this.deliveries.messages[0];
	}
}
