import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { SystemClock, SystemRandom, Topic } from "@joaofnds/flume";
import { MIN_LEASE_MS } from "@joaofnds/flume/testing";
import {
	faultUnderLoadScenario,
	NatsCluster,
} from "@joaofnds/flume-test-support";
import { JetStreamManager, jetstreamManager } from "@nats-io/jetstream";
import { connect, NatsConnection } from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { topicStreamName } from "../src/nats-names";
import { positionsIn, storedEventsIn } from "./support/jetstream-reads";
import { StreamLeaders } from "./support/stream-leaders";

const CLUSTER_FILE = join(__dirname, "..", "cluster.yaml");
const systemClock = new SystemClock();
const random = new SystemRandom();
const LEASE_MS = MIN_LEASE_MS;

describe("NatsBroker on a three-server cluster that loses the server leading a topic's stream and consumers", () => {
	let cluster: NatsCluster;
	let urls: string[];
	let inspector: NatsConnection;
	let manager: JetStreamManager;

	beforeAll(async () => {
		cluster = await NatsCluster.start(CLUSTER_FILE, random);
		urls = await Promise.all(
			NatsCluster.servers.map((server) => cluster.url(server)),
		);
		/** The cluster also advertises its containers' own addresses, and a dial to one the host cannot reach takes the driver 20 s. */
		inspector = await connect({ servers: urls, ignoreClusterUpdates: true });
		manager = await jetstreamManager(inspector);
	}, 120_000);

	afterAll(async () => {
		await inspector.close();
		await cluster[Symbol.asyncDispose]();
	});

	const storedEvents = storedEventsIn((read) => read(manager));
	const positions = positionsIn((read) => read(manager));

	it("resumes consuming and takes every confirmed emit to its effect once, keeping the live instance's broadcast position", async () => {
		const topic = `orders.${random.id()}`;

		const evidence = await faultUnderLoadScenario({
			clock: systemClock,
			random,
			topic,
			leaseMs: LEASE_MS,
			deliverWithinMs: LEASE_MS + 15_000,
			confirmAgainWithinMs: 30_000,
			broker: natsBroker({ servers: urls, replicas: 3 }),
			storedEvents,
			positions,
			fault: async () => {
				const leaders = new StreamLeaders({
					connection: inspector,
					manager,
					stream: topicStreamName(new Topic(topic)),
					clock: systemClock,
				});
				const killed = await leaders.gather();
				await cluster.kill(killed);
				await leaders.electedWithout(killed);
			},
		});

		expect(evidence.effects).toBeGreaterThanOrEqual(
			evidence.confirmedBeforeFault + evidence.confirmedAfterFault,
		);
	}, 120_000);
});
