import { SystemClock, SystemRandom } from "@joaofnds/flume";
import { createFlumeInstance } from "@joaofnds/flume/testing";
import {
	JetStreamSession,
	NatsTopologyStore,
} from "../../src/nats-topology-store";

export async function createRecordStream(
	session: JetStreamSession,
): Promise<void> {
	const topology = new NatsTopologyStore({
		session: () => session,
		replicas: 1,
		instance: createFlumeInstance({
			clock: new SystemClock(),
			random: new SystemRandom(),
		}),
	});

	await topology.serverTime();
}
