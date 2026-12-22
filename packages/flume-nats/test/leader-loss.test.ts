import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { SystemClock, SystemRandom, Topic } from "@joaofnds/flume";
import { MIN_LEASE_MS } from "@joaofnds/flume/testing";
import {
	faultUnderLoadScenario,
	NatsCluster,
	NatsClusterServer,
	pollUntil,
} from "@joaofnds/flume-test-support";
import { JetStreamManager, jetstreamManager } from "@nats-io/jetstream";
import { connect, NatsConnection, TimeoutError } from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { topicStreamName } from "../src/nats-names";
import { positionsIn, storedEventsIn } from "./support/jetstream-reads";

const CLUSTER_FILE = join(__dirname, "..", "cluster.yaml");
const systemClock = new SystemClock();
const random = new SystemRandom();
const LEASE_MS = MIN_LEASE_MS;
/** How long a cluster missing a server may take to elect new leaders. An election took 5 to 10 s on this cluster when measured. */
const ELECTED_WITHIN_MS = 20_000;

interface StepDownReply {
	readonly success?: boolean;
	readonly error?: { readonly description: string };
}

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
		inspector = await connect({ servers: urls });
		manager = await jetstreamManager(inspector);
	}, 120_000);

	afterAll(async () => {
		await inspector.close();
		await cluster[Symbol.asyncDispose]();
	});

	/** `undefined` while the cluster has no leader to answer for the resource. */
	async function answered<T>(read: () => Promise<T>): Promise<T | undefined> {
		try {
			return await read();
		} catch (error) {
			if (error instanceof TimeoutError) return undefined;
			throw error;
		}
	}

	/** The server leading the stream, then each server leading one of its consumers. */
	async function leadersOf(stream: string): Promise<(string | undefined)[]> {
		const info = await answered(() => manager.streams.info(stream));
		const consumers =
			(await answered(() => manager.consumers.list(stream).next())) ?? [];
		return [
			info?.cluster?.leader,
			...consumers.map((consumer) => consumer.cluster?.leader),
		];
	}

	/** Asks the consumer's group to hand its leadership to `server`, as an operator's preferred step-down does. */
	async function leadConsumerFrom(
		stream: string,
		consumer: string,
		server: string,
	): Promise<void> {
		const reply = (
			await inspector.request(
				`$JS.API.CONSUMER.LEADER.STEPDOWN.${stream}.${consumer}`,
				JSON.stringify({ placement: { preferred: server } }),
			)
		).json<StepDownReply>();
		expect(reply).toEqual(expect.objectContaining({ success: true }));
	}

	/** The cluster server `leader` names, refused when the stream has no leader to name. */
	function leadingServer(leader: string | undefined): NatsClusterServer {
		const server = NatsCluster.servers.find((name) => name === leader);
		if (server === undefined)
			throw new Error(
				`the stream's leader is ${leader}, not one of ${NatsCluster.servers.join(", ")}`,
			);
		return server;
	}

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
				const stream = topicStreamName(new Topic(topic));
				const [leader] = await leadersOf(stream);
				const killed = leadingServer(leader);
				for (const consumer of await manager.consumers.list(stream).next())
					if (consumer.cluster?.leader !== killed)
						await leadConsumerFrom(stream, consumer.name, killed);
				await pollUntil(
					"the stream's leader leads each of its consumers",
					async () =>
						(await leadersOf(stream)).every((server) => server === killed),
					ELECTED_WITHIN_MS,
					systemClock,
				);
				await cluster.kill(killed);
				await pollUntil(
					"the stream and its consumers elect new leaders",
					async () =>
						(await leadersOf(stream)).every(
							(server) => server !== undefined && server !== killed,
						),
					ELECTED_WITHIN_MS,
					systemClock,
				);
			},
		});

		expect(evidence.effects).toBeGreaterThanOrEqual(
			evidence.confirmedBeforeFault + evidence.confirmedAfterFault,
		);
	}, 120_000);
});
