import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { SystemClock, SystemRandom, Topic } from "@joaofnds/flume";
import { MIN_LEASE_MS } from "@joaofnds/flume/testing";
import {
	faultUnderLoadScenario,
	NatsCluster,
	pollUntil,
	REQUESTS_CAUGHT,
} from "@joaofnds/flume-test-support";
import { JetStreamManager, jetstreamManager } from "@nats-io/jetstream";
import { NatsConnection } from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { topicStreamName } from "../src/nats-names";
import { clusterObserver } from "./support/cluster-observer";
import {
	pendingIn,
	positionsIn,
	storedEventsIn,
} from "./support/jetstream-reads";
import { StreamLeaders } from "./support/stream-leaders";

const CLUSTER_FILE = join(__dirname, "..", "cluster.yaml");
const systemClock = new SystemClock();
const random = new SystemRandom();
const LEASE_MS = MIN_LEASE_MS;
/** How long emits may take to pile up while the stream has no leader. No acknowledgement waits then, since the server refuses one at once while its consumer has no leader. */
const EMITS_CAUGHT_WITHIN_MS = 10_000;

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
		inspector = await clusterObserver(urls);
		manager = await jetstreamManager(inspector);
	}, 120_000);

	afterAll(async () => {
		await inspector.close();
		await cluster[Symbol.asyncDispose]();
	});

	const storedEvents = storedEventsIn((read) => read(manager));
	const pending = pendingIn((read) => read(manager));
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
			pending,
			positions,
			fault: async (requests) => {
				const leaders = new StreamLeaders({
					connection: inspector,
					manager,
					stream: topicStreamName(new Topic(topic)),
					clock: systemClock,
				});
				const killed = await leaders.gather();
				await cluster.kill(killed);
				await pollUntil(
					"emits wait for a new leader",
					() => requests.emits >= REQUESTS_CAUGHT,
					EMITS_CAUGHT_WITHIN_MS,
					systemClock,
				);
				await leaders.electedWithout(killed);
			},
		});

		expect(evidence.effects).toBeGreaterThanOrEqual(
			evidence.confirmedBeforeFault + evidence.confirmedAfterFault,
		);
	}, 120_000);
});
