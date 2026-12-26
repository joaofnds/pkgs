import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";

import { SystemClock } from "@joaofnds/flume";
import {
	ConditionUnmetError,
	NatsCluster,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import {
	connect,
	ConnectionError,
	TimeoutError,
} from "@nats-io/transport-node";

import { clusterInspector } from "./support/cluster-inspector";
import { startedCluster } from "./support/started-cluster";
import { StreamLeaders } from "./support/stream-leaders";
import { whileDown } from "./support/while-down";

const SIGKILL_EXIT_CODE = 137;
const HEALTHY_WITHIN_MS = 30_000;
const systemClock = new SystemClock();

describe(NatsCluster, () => {
	let cluster: NatsCluster;

	beforeAll(async () => {
		cluster = await startedCluster();
	}, 120_000);

	beforeEach(
		() =>
			cluster.untilHealthy({
				withinMs: HEALTHY_WITHIN_MS,
				clock: systemClock,
			}),
		60_000,
	);

	afterAll(() => cluster[Symbol.asyncDispose](), 120_000);

	it("replicates a stream of three replicas on its three servers", async () => {
		await using n1 = await clusterInspector([await cluster.url("n1")]);

		const created = await n1.manager.streams.add({
			name: "replicated",
			subjects: ["replicated.>"],
			num_replicas: 3,
		});

		expect(
			[
				created.cluster?.leader,
				...(created.cluster?.replicas ?? []).map((r) => r.name),
			].toSorted(),
		).toEqual(["n1", "n2", "n3"]);
	});

	it("refuses connections to a stopped server, and serves it again with its streams once it starts", async () => {
		await using n1 = await clusterInspector([await cluster.url("n1")]);
		await n1.manager.streams.add({
			name: "restarted",
			subjects: ["restarted.>"],
			num_replicas: 3,
		});
		await n1.client.publish("restarted.kept", "kept");
		const stoppedUrl = await cluster.url("n3");

		const whileStopped = await whileDown(
			{
				takeDown: () => cluster.stop("n3"),
				bringBack: () => cluster.start("n3"),
			},
			() =>
				rejectionOf(
					connect({ servers: stoppedUrl, reconnect: false, timeout: 1_000 }),
				),
		);

		await using n3 = await clusterInspector([await cluster.url("n3")]);
		const kept = await n3.manager.streams.getMessage("restarted", { seq: 1 });

		expect({
			whileStopped,
			server: n3.connection.info?.server_name,
			kept: kept?.string(),
		}).toEqual({
			whileStopped: expect.any(ConnectionError),
			server: "n3",
			kept: "kept",
		});
	}, 120_000);

	it("refuses connections to a killed server, and serves it again with its streams once it starts", async () => {
		await using n1 = await clusterInspector([await cluster.url("n1")]);
		await n1.manager.streams.add({
			name: "killed",
			subjects: ["killed.>"],
			num_replicas: 3,
		});
		await n1.client.publish("killed.kept", "kept");
		const killedUrl = await cluster.url("n2");

		const whileKilled = await whileDown(
			{
				takeDown: () => cluster.kill("n2"),
				bringBack: () => cluster.start("n2"),
			},
			async () => ({
				refusal: await rejectionOf(
					connect({ servers: killedUrl, reconnect: false, timeout: 1_000 }),
				),
				exitCode: await cluster.exitCode("n2"),
			}),
		);

		await using n2 = await clusterInspector([await cluster.url("n2")]);
		await new StreamLeaders(n2, "killed", systemClock).moveStream("n2");
		const kept = await n2.manager.streams.getMessage("killed", { seq: 1 });

		expect({
			whileKilled,
			server: n2.connection.info?.server_name,
			kept: kept?.string(),
		}).toEqual({
			whileKilled: {
				refusal: expect.any(ConnectionError),
				exitCode: SIGKILL_EXIT_CODE,
			},
			server: "n2",
			kept: "kept",
		});
	}, 120_000);

	it("holds a paused server's replies until it unpauses", async () => {
		await using n2 = await clusterInspector([await cluster.url("n2")]);

		const whilePaused = await whileDown(
			{
				takeDown: () => cluster.pause("n2"),
				bringBack: () => cluster.unpause("n2"),
			},
			() =>
				rejectionOf(
					n2.connection.request("$JS.API.INFO", "", { timeout: 500 }),
				),
		);

		const reply = await n2.connection.request("$JS.API.INFO", "", {
			timeout: 5_000,
		});
		expect({
			whilePaused,
			afterwards: reply.json<{ readonly type: string }>().type,
		}).toEqual({
			whilePaused: expect.any(TimeoutError),
			afterwards: "io.nats.jetstream.api.v1.account_info_response",
		});
	});

	it("is not healthy until its paused server unpauses", async () => {
		const whilePaused = await whileDown(
			{
				takeDown: () => cluster.pause("n2"),
				bringBack: () => cluster.unpause("n2"),
			},
			() =>
				rejectionOf(
					cluster.untilHealthy({ withinMs: 1_000, clock: systemClock }),
				),
		);

		expect({
			whilePaused,
			afterwards: await cluster.untilHealthy({
				withinMs: HEALTHY_WITHIN_MS,
				clock: systemClock,
			}),
		}).toEqual({
			whilePaused: expect.any(ConditionUnmetError),
			afterwards: undefined,
		});
	}, 60_000);
});
