import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import {
	Flume,
	PublishRefusedError,
	PublishUnknownError,
	Retention,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe, RecordingHandler } from "@joaofnds/flume/testing";
import { NatsCluster, outcomeOf } from "@joaofnds/flume-test-support";
import { jetstreamManager } from "@nats-io/jetstream";
import { natsBroker } from "../src/index";
import {
	parkingStreamName,
	redriveStreamName,
	TOPOLOGY_STREAM,
	topicStreamName,
} from "../src/nats-names";
import { rejectionOf } from "./rejection-of";
import { clusterObserver } from "./support/cluster-observer";

const CLUSTER_FILE = join(__dirname, "..", "cluster.yaml");
const HOUR_MS = 60 * 60 * 1000;
const random = new SystemRandom();

interface ApiRequest {
	readonly subject: string;
	readonly body: string;
}

describe("NatsBroker on a three-server cluster", () => {
	let cluster: NatsCluster;
	let urls: string[];
	let flumes: Flume[] = [];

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
