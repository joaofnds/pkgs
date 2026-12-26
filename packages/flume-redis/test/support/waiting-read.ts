import { SystemClock, SystemRandom } from "@joaofnds/flume";
import {
	FlumeInstance,
	RunningConsumer,
	Subscription,
} from "@joaofnds/flume/adapter";
import { createFlumeInstance } from "@joaofnds/flume/adapter/testing";

import { RecordingBrokerProbe } from "../../src/test-support/recording-broker-probe";
import { InspectedServer } from "./inspected-server";
import { OpenedBrokers } from "./opened-brokers";

const systemClock = new SystemClock();
const random = new SystemRandom();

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
	const instance = createFlumeInstance({ clock: systemClock, random });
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
