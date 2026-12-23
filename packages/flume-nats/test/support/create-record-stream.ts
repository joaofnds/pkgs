import { SystemClock, SystemRandom } from "@joaofnds/flume";
import { createFlumeInstance, Declarer } from "@joaofnds/flume/testing";
import { JetStreamSession } from "../../src/jetstream-session";
import { NatsTopologyStore } from "../../src/nats-topology-store";
import { declaration } from "./declaration";
import { uniqueTestTopic } from "./unique-test-topic";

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

	await new Declarer(topology).declare({
		topics: declaration(uniqueTestTopic().topic).topics,
		subscriptions: [],
	});
}
