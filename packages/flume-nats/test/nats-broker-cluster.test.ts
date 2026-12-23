import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import {
	Flume,
	PublishRefusedError,
	PublishUnknownError,
	Retention,
	SystemClock,
	SystemRandom,
	Topic,
	TopicSweep,
} from "@joaofnds/flume";
import { FakeProbe, RecordingHandler } from "@joaofnds/flume/testing";
import {
	NatsCluster,
	NatsClusterServer,
	outcomeOf,
} from "@joaofnds/flume-test-support";
import {
	JetStreamManager,
	jetstream,
	jetstreamManager,
} from "@nats-io/jetstream";
import { connect, NatsConnection } from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import {
	parkingStreamName,
	redriveStreamName,
	TOPOLOGY_STREAM,
	topicStreamName,
	topicSubject,
} from "../src/nats-names";
import { NatsRetentionSweep } from "../src/nats-retention-sweep";
import {
	JetStreamSession,
	NatsTopologyStore,
} from "../src/nats-topology-store";
import { rejectionOf } from "./rejection-of";
import { clusterObserver } from "./support/cluster-observer";
import { StreamLeaders } from "./support/stream-leaders";

const CLUSTER_FILE = join(__dirname, "..", "cluster.yaml");
const HOUR_MS = 60 * 60 * 1000;
const SWEEP_PERIOD_MS = 60_000;
const systemClock = new SystemClock();
const random = new SystemRandom();

interface ApiRequest {
	readonly subject: string;
	readonly body: string;
}

function sessionThrough(
	connection: NatsConnection,
	manager: JetStreamManager,
): JetStreamSession {
	return {
		connection,
		manager,
		client: jetstream(connection),
		state: { connected: true },
	};
}

/** A sweep of the topic that takes every message it holds. */
function everythingOn(topic: Topic): TopicSweep {
	return {
		topic,
		strategy: "window",
		cutoffMs: systemClock.now().getTime() + HOUR_MS,
		periodMs: SWEEP_PERIOD_MS,
		signal: new AbortController().signal,
		counted: () => {},
		parkings: [],
		expired: () => {},
	};
}

describe("NatsBroker on a three-server cluster", () => {
	let cluster: NatsCluster;
	let urls: string[];
	let flumes: Flume[] = [];
	let connections: NatsConnection[] = [];

	beforeAll(async () => {
		cluster = await NatsCluster.start(CLUSTER_FILE, random);
		urls = await Promise.all(
			NatsCluster.servers.map((server) => cluster.url(server)),
		);
	}, 120_000);

	afterAll(() => cluster[Symbol.asyncDispose]());

	afterEach(async () => {
		await Promise.all(flumes.map((flume) => flume.stop()));
		flumes = [];
		await Promise.all(connections.map((connection) => connection.close()));
		connections = [];
	});

	function instance(topic: string): Flume {
		const flume = new Flume({
			namespace: "billing",
			broker: natsBroker({ servers: urls, replicas: 3 }),
			probe: new FakeProbe(),
		});
		flumes.push(flume);
		flume.topic(topic, {
			retention: Retention.window({ maxAgeMs: HOUR_MS }),
		});
		flume.on(topic, "charge", new RecordingHandler());
		return flume;
	}

	/** An instance that publishes with deduplication on, through the one server named. */
	function deduplicatingThrough({
		server,
		topic,
		publishDeadlineMs,
	}: {
		readonly server: string;
		readonly topic: string;
		readonly publishDeadlineMs: number;
	}): Flume {
		const flume = new Flume({
			namespace: "billing",
			broker: natsBroker({
				servers: [server],
				replicas: 3,
				deduplication: true,
			}),
			probe: new FakeProbe(),
			publishDeadlineMs,
		});
		flumes.push(flume);
		flume.topic(topic, {
			retention: Retention.window({ maxAgeMs: HOUR_MS }),
		});
		return flume;
	}

	async function leadersOf(
		stream: string,
		connection: NatsConnection,
	): Promise<StreamLeaders> {
		return new StreamLeaders({
			connection,
			manager: await jetstreamManager(connection),
			stream,
			clock: systemClock,
		});
	}

	function urlsWithout(excluded: NatsClusterServer): Promise<string[]> {
		return Promise.all(
			NatsCluster.servers
				.filter((server) => server !== excluded)
				.map((server) => cluster.url(server)),
		);
	}

	/** Pauses the server until the returned value is disposed. */
	async function pausing(server: NatsClusterServer): Promise<AsyncDisposable> {
		await cluster.pause(server);
		return { [Symbol.asyncDispose]: () => cluster.unpause(server) };
	}

	async function apiRequestsWhile(
		act: () => Promise<void>,
	): Promise<ApiRequest[]> {
		const inspector = await clusterObserver(urls);
		const requests: ApiRequest[] = [];
		const subscription = inspector.subscribe("$JS.API.>", {
			callback: (_, message) => {
				requests.push({ subject: message.subject, body: message.string() });
			},
		});
		await inspector.flush();
		try {
			await act();
			await inspector.flush();
		} finally {
			subscription.unsubscribe();
			await inspector.close();
		}
		return requests;
	}

	it("reads every topology entry at start with a stream get of the last message on its subject, never a direct get", async () => {
		const topic = `orders.${random.id()}`;
		await instance(topic).declare();

		const requests = await apiRequestsWhile(() => instance(topic).start());

		const reads = requests.filter(
			({ subject }) =>
				subject.startsWith("$JS.API.DIRECT.GET.") ||
				subject.startsWith("$JS.API.STREAM.MSG.GET."),
		);
		expect(reads.length).toBeGreaterThan(0);
		expect(
			reads.map(({ subject, body }) => ({
				subject,
				lastBySubject: "last_by_subj" in JSON.parse(body),
			})),
		).toEqual(
			reads.map(() => ({
				subject: `$JS.API.STREAM.MSG.GET.${TOPOLOGY_STREAM}`,
				lastBySubject: true,
			})),
		);
	});

	it("starts every instance that declares the same new topics at once", async () => {
		const topics = Array.from({ length: 12 }, () => `orders.${random.id()}`);
		const instances = topics.flatMap((topic) => [
			instance(topic),
			instance(topic),
			instance(topic),
			instance(topic),
		]);

		const starts = await Promise.allSettled(
			instances.map((flume) => flume.start()),
		);

		expect(starts).toEqual(
			instances.map(() => ({ status: "fulfilled", value: undefined })),
		);
	}, 60_000);

	it("creates an entry several instances write at once so that each reads it back, whoever wrote it", async () => {
		const stores = await Promise.all(
			urls.map(async (url) => {
				const connection = await connect({ servers: url });
				connections.push(connection);
				const session = sessionThrough(
					connection,
					await jetstreamManager(connection),
				);
				return new NatsTopologyStore({
					session: () => session,
					replicas: 3,
					instance: { id: random.id(), clock: systemClock, random },
				});
			}),
		);
		await stores[0].serverTime();
		const written = new TextEncoder().encode("entry");
		const writers = [...stores, ...stores, ...stores, ...stores];
		const addresses = Array.from({ length: 200 }, () => ({
			kind: "topic" as const,
			topic: new Topic(`orders.${random.id()}`),
		}));

		const read = await Array.fromAsync(addresses, (address) =>
			Promise.all(
				writers.map(async (store) => {
					await store.createEntry(address, written);
					return store.readEntry(address);
				}),
			),
		);

		expect(read.flat().filter(({ kind }) => kind === "absent")).toEqual([]);
	});

	it.each(NatsCluster.servers.map((server) => ({ server })))(
		"declares new topics while the cluster takes $server back, after the others elected leaders without it",
		async ({ server }) => {
			await instance(`orders.${random.id()}`).declare();
			const declaring = Array.from({ length: 6 }, () =>
				instance(`orders.${random.id()}`),
			);
			await using running = await clusterObserver(await urlsWithout(server));
			const leaders = await leadersOf(TOPOLOGY_STREAM, running);
			await cluster.pause(server);
			await leaders.electedWithout(server);
			await cluster.unpause(server);

			const declarations = await Promise.allSettled(
				declaring.map((flume) => flume.declare()),
			);

			expect(declarations).toEqual(
				declaring.map(() => ({ status: "fulfilled", value: undefined })),
			);
		},
		60_000,
	);

	it("raises the replicas of every stream a reconcile finds short of them, each reported as drift until then", async () => {
		const topic = `orders.${random.id()}`;
		await instance(topic).declare();
		await using inspector = await clusterObserver(urls);
		const manager = await jetstreamManager(inspector);
		const named = new Topic(topic);
		const streams = [
			topicStreamName(named),
			parkingStreamName(named),
			redriveStreamName(named),
			TOPOLOGY_STREAM,
		];
		for (const stream of streams)
			await manager.streams.update(stream, { num_replicas: 1 });
		const short = instance(topic);
		await short.start();

		await instance(topic).declare({ reconcile: true });

		const infos = await Promise.all(
			streams.map((stream) => manager.streams.info(stream)),
		);
		expect({
			drift: short.status().drift.map(({ field }) => field),
			replicas: infos.map(({ config }) => config.num_replicas),
		}).toEqual({
			drift: [
				"num_replicas",
				"record.num_replicas",
				"parking.num_replicas",
				"redrive.num_replicas",
			],
			replicas: [3, 3, 3, 3],
		});
	}, 60_000);

	it.each([
		{ which: "first", index: 0 },
		{ which: "second", index: 1 },
	])(
		"sweeps nothing from a topic while its stream's $which follower leads one of its consumers and does not answer, and counts that consumer's loss once another leads it",
		async ({ index }) => {
			const topic = new Topic(`orders.${random.id()}`);
			const stream = topicStreamName(topic);
			await instance(topic.name).declare();
			await using inspector = await clusterObserver(urls);
			await jetstream(inspector).publish(topicSubject(topic), "");
			const placement = await leadersOf(stream, inspector);
			const leader = await placement.streamLeader();
			const [paused] = NatsCluster.servers
				.filter((server) => server !== leader)
				.slice(index);
			await placement.moveConsumer("billing__charge", paused);
			for (const read of [parkingStreamName(topic), TOPOLOGY_STREAM])
				await (await leadersOf(read, inspector)).moveStream(leader);
			await using running = await clusterObserver(await urlsWithout(paused));
			const leaders = await leadersOf(stream, running);
			const manager = await jetstreamManager(running);
			const session = sessionThrough(running, manager);
			const retention = new NatsRetentionSweep(() => session, {
				clock: systemClock,
				random,
			});
			await using _ = await pausing(paused);

			const failure = await rejectionOf(retention.sweep(everythingOn(topic)));

			const { state } = await manager.streams.info(stream);
			await leaders.electedWithout(paused);
			await retention.sweep(everythingOn(topic));
			const [gap] = await retention.gaps(topic);
			expect({
				failure,
				kept: state.messages,
				neverDelivered: gap?.totals.neverDelivered.count,
			}).toEqual({ failure: expect.any(Error), kept: 1, neverDelivered: 1 });
		},
		120_000,
	);

	it("holds a retry of an emit still short of its quorum until the followers resume, and stores the event once", async () => {
		const topic = `orders.${random.id()}`;
		await instance(topic).declare();
		await using inspector = await clusterObserver([await cluster.url("n1")]);
		const manager = await jetstreamManager(inspector);
		const stream = topicStreamName(new Topic(topic));
		const { cluster: placement } = await manager.streams.info(stream);
		const leader = NatsCluster.servers.find(
			(server) => server === placement?.leader,
		);
		if (leader === undefined) throw new Error(`${stream} has no leader`);
		const followers = NatsCluster.servers.filter((server) => server !== leader);
		const leaderUrl = await cluster.url(leader);
		const first = deduplicatingThrough({
			server: leaderUrl,
			topic,
			publishDeadlineMs: 1_000,
		});
		const retrying = deduplicatingThrough({
			server: leaderUrl,
			topic,
			publishDeadlineMs: 10_000,
		});
		await Promise.all([first.start(), retrying.start()]);
		await using watcher = await clusterObserver([leaderUrl]);
		const inProcess = Promise.withResolvers<void>();
		watcher.subscribe("_INBOX.>", {
			callback: (_, reply) => {
				if (reply.string().includes("duplicate message id is in process"))
					inProcess.resolve();
			},
		});
		await watcher.flush();
		await Promise.all(followers.map((server) => cluster.pause(server)));

		const unknown = await rejectionOf(first.emit(topic, 1, { id: "order-1" }));
		const retry = outcomeOf(retrying.emit(topic, 1, { id: "order-1" }));
		await inProcess.promise;
		await Promise.all(followers.map((server) => cluster.unpause(server)));

		expect({
			unknown,
			retry: await retry,
			stored: (await manager.streams.info(stream)).state.messages,
		}).toEqual({
			unknown: expect.objectContaining({
				constructor: PublishUnknownError,
				reason: "deadline",
			}),
			retry: "stored",
			stored: 1,
		});
	});
});

describe("NatsBroker on a three-server cluster whose server holding a topic's only replica stops", () => {
	let cluster: NatsCluster;

	beforeAll(async () => {
		cluster = await NatsCluster.start(CLUSTER_FILE, random);
	}, 120_000);

	afterAll(() => cluster[Symbol.asyncDispose]());

	function singleReplicaInstance(servers: string[], topic: string): Flume {
		const flume = new Flume({
			namespace: "billing",
			broker: natsBroker({ servers, replicas: 1 }),
			probe: new FakeProbe(),
		});
		flume.topic(topic, {
			retention: Retention.window({ maxAgeMs: HOUR_MS }),
		});
		return flume;
	}

	it("refuses an emit as unavailable, and the stream holds nothing once the server is back", async () => {
		const topic = `orders.${random.id()}`;
		const urls = await Promise.all(
			NatsCluster.servers.map((server) => cluster.url(server)),
		);
		const declaring = singleReplicaInstance(urls, topic);
		await declaring.declare();
		await declaring.stop();
		await using inspector = await clusterObserver(urls);
		const manager = await jetstreamManager(inspector);
		const stream = topicStreamName(new Topic(topic));
		const { cluster: placement } = await manager.streams.info(stream);
		const holder = NatsCluster.servers.find(
			(server) => server === placement?.leader,
		);
		const through = NatsCluster.servers.find((server) => server !== holder);
		if (holder === undefined || through === undefined)
			throw new Error(`${stream} has no server to publish through`);
		const publishing = singleReplicaInstance(
			[await cluster.url(through)],
			topic,
		);
		await publishing.start();
		await cluster.stop(holder);

		const refusal = await rejectionOf(
			publishing.emit(topic, 1, { id: "order-1" }),
		);

		await publishing.stop();
		await cluster.start(holder);
		expect({
			refusal,
			stored: (await manager.streams.info(stream)).state.messages,
		}).toEqual({
			refusal: expect.objectContaining({
				constructor: PublishRefusedError,
				reason: "unavailable",
			}),
			stored: 0,
		});
	}, 120_000);
});
