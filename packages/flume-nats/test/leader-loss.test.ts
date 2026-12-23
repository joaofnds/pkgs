import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import { join } from "node:path";
import {
	broadcastThresholdMs,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { MIN_LEASE_MS } from "@joaofnds/flume/testing";
import {
	elapsed,
	FaultUnderLoadEvidence,
	faultUnderLoadScenario,
	NatsCluster,
	RequestsInFlight,
	untilInFlight,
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

describe("NatsBroker on a three-server cluster that loses the server leading a topic's stream and consumers", () => {
	let cluster: NatsCluster;
	let urls: string[];
	let inspector: NatsConnection;
	let manager: JetStreamManager;

	beforeAll(async () => {
		cluster = await NatsCluster.start(CLUSTER_FILE, random);
	}, 120_000);

	beforeEach(async () => {
		await Promise.all(
			NatsCluster.servers.map((server) => cluster.start(server)),
		);
		urls = await Promise.all(
			NatsCluster.servers.map((server) => cluster.url(server)),
		);
		inspector = await clusterObserver(urls);
		manager = await jetstreamManager(inspector);
	}, 60_000);

	afterEach(async () => {
		await inspector.close();
	});

	afterAll(async () => {
		await cluster[Symbol.asyncDispose]();
	});

	const storedEvents = storedEventsIn((read) => read(manager));
	const pending = pendingIn((read) => read(manager));
	const positions = positionsIn((read) => read(manager));

	async function underLoad(
		fault: (
			leaders: StreamLeaders,
			requests: RequestsInFlight,
		) => Promise<void>,
	): Promise<FaultUnderLoadEvidence> {
		const topic = `orders.${random.id()}`;
		const leaders = new StreamLeaders({
			connection: inspector,
			manager,
			stream: topicStreamName(new Topic(topic)),
			clock: systemClock,
		});

		return faultUnderLoadScenario({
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
			fault: (requests) => fault(leaders, requests),
		});
	}

	it("resumes consuming and takes every confirmed emit to its effect once, keeping the live instance's broadcast position", async () => {
		const evidence = await underLoad(async (leaders, requests) => {
			const killed = await leaders.gather();

			await cluster.pause(killed);
			await untilInFlight(requests, systemClock);
			await cluster.kill(killed);
			await leaders.electedWithout(killed);
		});

		expect(evidence.effects).toBeGreaterThanOrEqual(
			evidence.confirmedBeforeFault + evidence.confirmedAfterFault,
		);
	}, 120_000);

	it("keeps the live instance's broadcast position while no leader can be elected for longer than an idle position is kept", async () => {
		const evidence = await underLoad(async (leaders) => {
			const leader = await leaders.gather();
			const [peer] = NatsCluster.servers.filter((name) => name !== leader);

			await Promise.all([cluster.kill(leader), cluster.kill(peer)]);
			await elapsed(broadcastThresholdMs(LEASE_MS) + 1_000, systemClock);
			await Promise.all([cluster.start(leader), cluster.start(peer)]);
			await leaders.elected();
		});

		expect(evidence.effects).toBeGreaterThanOrEqual(
			evidence.confirmedBeforeFault + evidence.confirmedAfterFault,
		);
	}, 120_000);
});
