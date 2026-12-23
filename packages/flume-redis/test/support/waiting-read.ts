import { FlumeInstance, RunningConsumer, Subscription } from "@joaofnds/flume";
import { RecordingBrokerProbe } from "../../src/test-support/recording-broker-probe";
import { flumeInstance } from "./flume-instance";
import { InspectedServer } from "./inspected-server";
import { OpenedBrokers } from "./opened-brokers";

export interface WaitingRead {
	readonly sub: Subscription;
	readonly instance: FlumeInstance;
	readonly probe: RecordingBrokerProbe;
	readonly consumer: RunningConsumer;
}

export async function waitingRead(
	server: InspectedServer,
	brokers: OpenedBrokers,
	url: string,
): Promise<WaitingRead> {
	const instance = flumeInstance();
	const probe = new RecordingBrokerProbe();
	const { broker, sub } = await brokers.declare({
		instance,
		url,
		probe,
	});
	const consumer = await brokers.consume(broker, sub, async () => {});

	await server.connections.untilReadWaits(instance);

	return { sub, instance, probe, consumer };
}
