import { SystemClock, SystemRandom } from "@joaofnds/flume";
import { createFlumeInstance, Declarer } from "@joaofnds/flume/adapter/testing";

import { JetStreamSession } from "../../src/jetstream-session";
import { NatsTopologyStore } from "../../src/nats-topology-store";
import { declaration } from "./declaration";
import { uniqueTopic } from "./unique-topic";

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
		topics: declaration(uniqueTopic()).topics,
		subscriptions: [],
	});
}
