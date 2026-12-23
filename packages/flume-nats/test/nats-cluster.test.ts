import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { NatsCluster } from "@joaofnds/flume-test-support";
import {
	ConnectionError,
	connect,
	TimeoutError,
} from "@nats-io/transport-node";
import { rejectionOf } from "./rejection-of";
import { clusterInspector } from "./support/cluster-inspector";
import { startedCluster } from "./support/started-cluster";

const SIGKILL_EXIT_CODE = 137;

describe(NatsCluster, () => {
	let cluster: NatsCluster;

	beforeAll(async () => {
		cluster = await startedCluster();
	}, 120_000);

	afterAll(() => cluster[Symbol.asyncDispose]());

	it("replicates a stream of three replicas on its three servers", async () => {
		await using n1 = await clusterInspector([await cluster.url("n1")]);

		const { cluster: placement } = await n1.manager.streams.add({
			name: "replicated",
			subjects: ["replicated.>"],
			num_replicas: 3,
		});

		expect(
			[
				placement?.leader,
				...(placement?.replicas ?? []).map((r) => r.name),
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
		await cluster.stop("n3");
		const whileStopped = await rejectionOf(
			connect({ servers: stoppedUrl, reconnect: false, timeout: 1_000 }),
		);

		await cluster.start("n3");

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
	});

	it("refuses connections to a killed server, and serves it again with its streams once it starts", async () => {
		await using n1 = await clusterInspector([await cluster.url("n1")]);
		await n1.manager.streams.add({
			name: "killed",
			subjects: ["killed.>"],
			num_replicas: 3,
		});
		await n1.client.publish("killed.kept", "kept");
		const killedUrl = await cluster.url("n2");
		await cluster.kill("n2");
		const whileKilled = await rejectionOf(
			connect({ servers: killedUrl, reconnect: false, timeout: 1_000 }),
		);
		const exitCode = await cluster.exitCode("n2");

		await cluster.start("n2");

		await using n2 = await clusterInspector([await cluster.url("n2")]);
		const kept = await n2.manager.streams.getMessage("killed", { seq: 1 });

		expect({
			whileKilled,
			exitCode,
			server: n2.connection.info?.server_name,
			kept: kept?.string(),
		}).toEqual({
			whileKilled: expect.any(ConnectionError),
			exitCode: SIGKILL_EXIT_CODE,
			server: "n2",
			kept: "kept",
		});
	});

	it("holds a paused server's replies until it unpauses", async () => {
		await using n2 = await clusterInspector([await cluster.url("n2")]);
		await cluster.pause("n2");

		const whilePaused = await rejectionOf(
			n2.connection.request("$JS.API.INFO", "", { timeout: 500 }),
		);
		await cluster.unpause("n2");

		expect({
			whilePaused,
			afterwards: (
				await n2.connection.request("$JS.API.INFO", "", { timeout: 5_000 })
			).json<{ type: string }>().type,
		}).toEqual({
			whilePaused: expect.any(TimeoutError),
			afterwards: "io.nats.jetstream.api.v1.account_info_response",
		});
	});
});
