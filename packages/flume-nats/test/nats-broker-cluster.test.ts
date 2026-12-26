import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";

import {
	PublishRefusedError,
	PublishUnknownError,
	Retention,
	SystemClock,
	SystemRandom,
	Topic,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import {
	NatsCluster,
	outcomeOf,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import { createFlumeInstance } from "@joaofnds/flume/adapter/testing";

import { NatsBroker } from "../src/nats-broker";
import { NatsBrokerOptions } from "../src/nats-broker-options";
import {
	parkingStreamName,
	redriveStreamName,
	topicStreamName,
	topicSubject,
	TOPOLOGY_STREAM,
} from "../src/nats-names";
import { NatsTopologyStore } from "../src/nats-topology-store";
import { ApiRequests } from "./support/api-requests";
import { clusterInspector } from "./support/cluster-inspector";
import { clusterUrls } from "./support/cluster-urls";
import { everythingOn } from "./support/everything-on";
import { listeningFor } from "./support/listening-for";
import { OpenedFlumes } from "./support/opened-flumes";
import { pausedServer } from "./support/paused-server";
import { retentionSweepOver } from "./support/retention-sweep-over";
import { serversOtherThan } from "./support/servers-other-than";
import { startedCluster } from "./support/started-cluster";
import { StreamLeaders } from "./support/stream-leaders";
import { whileDown } from "./support/while-down";
import { withCharge } from "./support/with-charge";

const HOUR_MS = 60 * 60 * 1000;
const HOURLY = { retention: Retention.window({ maxAgeMs: HOUR_MS }) };
const DUPLICATE_IN_PROCESS = '"err_code":10158';
const systemClock = new SystemClock();
const random = new SystemRandom();

describe(NatsBroker, () => {
	describe("on a three-server cluster", () => {
		const flumes = new OpenedFlumes();
		let cluster: NatsCluster;
		let urls: string[];
		let broker: Partial<NatsBrokerOptions>;

		beforeAll(async () => {
			cluster = await startedCluster();
			urls = await clusterUrls(cluster);
			broker = { servers: urls, replicas: 3 };
		}, 120_000);

		beforeEach(
			() => cluster.untilHealthy({ withinMs: 30_000, clock: systemClock }),
			60_000,
		);

		afterAll(() => cluster[Symbol.asyncDispose](), 120_000);

		afterEach(() => flumes.stop());

		it("reads every topology entry at start with a stream get of the last message on its subject, never a direct get", async () => {
			const topic = `orders.${random.id()}`;
			await withCharge(flumes.open({ broker }), topic).declare();
			await using requests = await ApiRequests.on("$JS.API.>", {
				servers: urls,
				ignoreClusterUpdates: true,
			});

			await withCharge(flumes.open({ broker }), topic).start();

			const heard = await requests.heard();
			const reads = heard
				.filter(({ subject }) => subject.includes(".GET."))
				.map(({ subject, body }) => [
					subject,
					...Object.keys(JSON.parse(body)),
				]);

			expect(Array.from(new Set(reads.map((read) => read.join(" "))))).toEqual([
				`$JS.API.STREAM.MSG.GET.${TOPOLOGY_STREAM} last_by_subj`,
			]);
		});

		it("refuses as unavailable a topic whose replicas need more servers than answer", async () => {
			const topic = `orders.${random.id()}`;
			const wider = { servers: urls, replicas: 4 };

			const refusal = await rejectionOf(
				withCharge(flumes.open({ broker: wider }), topic).declare(),
			);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyWriteRefusedError,
					reason: "unavailable",
					cause: expect.objectContaining({ code: 10005 }),
				}),
			);
		});

		it("starts every instance that declares the same new topics at once", async () => {
			const topics = Array.from({ length: 12 }, () => `orders.${random.id()}`);
			const instances = topics.flatMap((topic) =>
				Array.from({ length: 4 }, () =>
					withCharge(flumes.open({ broker }), topic),
				),
			);

			const starts = await Promise.allSettled(
				instances.map((flume) => flume.start()),
			);

			expect(starts).toEqual(
				instances.map(() => ({ status: "fulfilled", value: undefined })),
			);
		}, 60_000);

		it("gives every instance that creates one entry at once the entry stored, whoever wrote it", async () => {
			await using opened = new AsyncDisposableStack();
			const stores = await Promise.all(
				urls.map(async (url) => {
					const inspector = opened.use(await clusterInspector([url]));
					return new NatsTopologyStore({
						session: () => inspector,
						replicas: 3,
						instance: createFlumeInstance({ clock: systemClock, random }),
					});
				}),
			);
			const writers = [...stores, ...stores, ...stores, ...stores];
			const addresses = Array.from({ length: 200 }, () => ({
				kind: "topic" as const,
				topic: new Topic(`orders.${random.id()}`),
			}));

			const created = await Array.fromAsync(addresses, (address) =>
				Promise.all(
					writers.map((store, writer) =>
						store.createEntry(address, () => new Uint8Array([writer])),
					),
				),
			);

			const entriesPerAddress = created.map(
				(entries) => new Set(entries.map(([writer]) => writer)).size,
			);

			expect(entriesPerAddress).toEqual(addresses.map(() => 1));
		});

		it.each(NatsCluster.servers.map((server) => ({ server })))(
			"declares new topics while the cluster takes $server back, after the others elected leaders without it",
			async ({ server }) => {
				await withCharge(
					flumes.open({ broker }),
					`orders.${random.id()}`,
				).declare();
				const declaring = Array.from({ length: 6 }, () =>
					withCharge(flumes.open({ broker }), `orders.${random.id()}`),
				);
				await using running = await clusterInspector(
					await clusterUrls(cluster, serversOtherThan(server)),
				);
				const leaders = new StreamLeaders(
					running,
					TOPOLOGY_STREAM,
					systemClock,
				);
				await whileDown(
					{
						takeDown: () => cluster.pause(server),
						bringBack: () => cluster.unpause(server),
					},
					() => leaders.electedWithout(server),
				);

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
			const topic = new Topic(`orders.${random.id()}`);
			const streams = [
				topicStreamName(topic),
				parkingStreamName(topic),
				redriveStreamName(topic),
				TOPOLOGY_STREAM,
			];
			await withCharge(flumes.open({ broker }), topic.name).declare();
			await using inspector = await clusterInspector(urls);
			await Promise.all(
				streams.map((stream) =>
					inspector.manager.streams.update(stream, { num_replicas: 1 }),
				),
			);
			const short = withCharge(flumes.open({ broker }), topic.name);
			await short.start();

			await withCharge(flumes.open({ broker }), topic.name).declare({
				reconcile: true,
			});

			const configs = await Promise.all(
				streams.map((stream) => inspector.streamConfig(stream)),
			);

			expect({
				drift: short.status().drift.map(({ field }) => field),
				replicas: configs.map(({ num_replicas }) => num_replicas),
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

		it("leaves the replicas of the streams other services share as they are on a reconcile that declares fewer", async () => {
			const topic = new Topic(`orders.${random.id()}`);
			const shared = [
				parkingStreamName(topic),
				redriveStreamName(topic),
				TOPOLOGY_STREAM,
			];
			await withCharge(flumes.open({ broker }), topic.name).declare();
			const fewer = { servers: urls, replicas: 1 };

			await withCharge(flumes.open({ broker: fewer }), topic.name).declare({
				reconcile: true,
			});

			await using inspector = await clusterInspector(urls);
			const configs = await Promise.all(
				shared.map((stream) => inspector.streamConfig(stream)),
			);

			expect(configs.map(({ num_replicas }) => num_replicas)).toEqual([
				3, 3, 3,
			]);
		}, 60_000);

		it.each([
			{ which: "first", index: 0 },
			{ which: "second", index: 1 },
		])(
			"sweeps nothing while its stream's $which follower leads a consumer and does not answer, and counts the loss once another leads",
			async ({ index }) => {
				const topic = new Topic(`orders.${random.id()}`);
				const stream = topicStreamName(topic);
				await withCharge(flumes.open({ broker }), topic.name).declare();
				await using inspector = await clusterInspector(urls);
				await inspector.client.publish(topicSubject(topic), "");
				const placement = new StreamLeaders(inspector, stream, systemClock);
				const leader = await placement.streamLeader();
				const paused = serversOtherThan(leader)[index];
				await placement.moveConsumer("billing__charge", paused);
				await new StreamLeaders(
					inspector,
					parkingStreamName(topic),
					systemClock,
				).moveStream(leader);
				await new StreamLeaders(
					inspector,
					TOPOLOGY_STREAM,
					systemClock,
				).moveStream(leader);
				await using running = await clusterInspector(
					await clusterUrls(cluster, serversOtherThan(paused)),
				);
				const leaders = new StreamLeaders(running, stream, systemClock);
				const retention = retentionSweepOver(running, systemClock);
				await using _ = await pausedServer(cluster, paused);

				const failure = await rejectionOf(retention.sweep(everythingOn(topic)));

				const info = await running.manager.streams.info(stream);
				await leaders.electedWithout(paused);
				await retention.sweep(everythingOn(topic));
				const [gap] = await retention.gaps(topic);

				expect({
					failure,
					kept: info.state.messages,
					neverDelivered: gap?.totals.neverDelivered.count,
				}).toEqual({ failure: expect.any(Error), kept: 1, neverDelivered: 1 });
			},
			120_000,
		);

		it("holds a retry of an emit still short of its quorum until the followers resume, and stores the event once", async () => {
			const topic = `orders.${random.id()}`;
			const stream = topicStreamName(new Topic(topic));
			await withCharge(flumes.open({ broker }), topic).declare();
			await using inspector = await clusterInspector([await cluster.url("n1")]);
			const leader = await new StreamLeaders(
				inspector,
				stream,
				systemClock,
			).streamLeader();
			const followers = serversOtherThan(leader);
			const throughLeader = {
				servers: [await cluster.url(leader)],
				replicas: 3,
				deduplication: true,
			};
			const first = flumes.open({
				broker: throughLeader,
				publishDeadlineMs: 1_000,
			});
			const retrying = flumes.open({
				broker: throughLeader,
				publishDeadlineMs: 10_000,
			});
			first.topic(topic, HOURLY);
			retrying.topic(topic, HOURLY);
			await Promise.all([first.start(), retrying.start()]);
			await using watcher = await clusterInspector(throughLeader.servers);
			const inProcess = await listeningFor(
				DUPLICATE_IN_PROCESS,
				watcher.connection,
			);

			const { unknown, retry } = await whileDown(
				{
					takeDown: () =>
						Promise.all(followers.map((server) => cluster.pause(server))),
					bringBack: () =>
						Promise.all(followers.map((server) => cluster.unpause(server))),
				},
				async () => {
					const unknown = await rejectionOf(
						first.emit(topic, 1, { id: "order-1" }),
					);
					const retry = outcomeOf(retrying.emit(topic, 1, { id: "order-1" }));

					await inProcess.heard;

					return { unknown, retry };
				},
			);

			const retried = await retry;
			const info = await inspector.manager.streams.info(stream);

			expect({
				unknown,
				retry: retried,
				stored: info.state.messages,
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

	describe("on a three-server cluster whose server holding a topic's only replica stops", () => {
		const flumes = new OpenedFlumes();
		let cluster: NatsCluster;

		beforeAll(async () => {
			cluster = await startedCluster();
		}, 120_000);

		afterAll(() => cluster[Symbol.asyncDispose](), 120_000);

		afterEach(() => flumes.stop());

		it("refuses an emit as unavailable, and the stream holds nothing once the server is back", async () => {
			const topic = `orders.${random.id()}`;
			const stream = topicStreamName(new Topic(topic));
			const urls = await clusterUrls(cluster);
			const declaring = flumes.open({ broker: { servers: urls } });
			declaring.topic(topic, HOURLY);
			await declaring.declare();
			await using inspector = await clusterInspector(urls);
			const holder = await new StreamLeaders(
				inspector,
				stream,
				systemClock,
			).streamLeader();
			const [through] = serversOtherThan(holder);
			const publishing = flumes.open({
				broker: { servers: [await cluster.url(through)] },
			});
			publishing.topic(topic, HOURLY);
			await publishing.start();
			await cluster.stop(holder);

			const refusal = await rejectionOf(
				publishing.emit(topic, 1, { id: "order-1" }),
			);

			await publishing.stop();
			await cluster.start(holder);

			const info = await inspector.manager.streams.info(stream);
			expect({
				refusal,
				stored: info.state.messages,
			}).toEqual({
				refusal: expect.objectContaining({
					constructor: PublishRefusedError,
					reason: "unavailable",
				}),
				stored: 0,
			});
		}, 120_000);
	});
});
