import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { SystemRandom } from "@joaofnds/flume";
import { NatsCluster, NatsClusterServer } from "@joaofnds/flume-test-support";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import {
	ConnectionError,
	connect,
	NatsConnection,
	TimeoutError,
} from "@nats-io/transport-node";
import { rejectionOf } from "./rejection-of";

const CLUSTER_FILE = join(__dirname, "..", "cluster.yaml");
/** The exit code of a process SIGKILL ended, 128 plus the signal's number, 9. */
const SIGKILL_EXIT_CODE = 137;

describe(NatsCluster, () => {
	let cluster: NatsCluster;

	beforeAll(async () => {
		cluster = await NatsCluster.start(CLUSTER_FILE, new SystemRandom());
	}, 120_000);

	afterAll(() => cluster[Symbol.asyncDispose]());

	async function connectedTo(
		server: NatsClusterServer,
	): Promise<NatsConnection> {
		return connect({
			servers: await cluster.url(server),
			noRandomize: true,
			ignoreClusterUpdates: true,
		});
	}

	it("replicates a stream of three replicas on its three servers", async () => {
		await using nc = await connectedTo("n1");
		const jsm = await jetstreamManager(nc);

		const { cluster: placement } = await jsm.streams.add({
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
		await using n1 = await connectedTo("n1");
		await (
			await jetstreamManager(n1)
		).streams.add({
			name: "restarted",
			subjects: ["restarted.>"],
			num_replicas: 3,
		});
		await jetstream(n1).publish("restarted.kept", "kept");
		const stoppedUrl = await cluster.url("n3");
		await cluster.stop("n3");
		const whileStopped = await rejectionOf(
			connect({ servers: stoppedUrl, reconnect: false, timeout: 1_000 }),
		);

		await cluster.start("n3");

		await using n3 = await connectedTo("n3");
		const kept = await (
			await jetstreamManager(n3)
		).streams.getMessage("restarted", { seq: 1 });
		expect({
			whileStopped,
			server: n3.info?.server_name,
			kept: kept?.string(),
		}).toEqual({
			whileStopped: expect.any(ConnectionError),
			server: "n3",
			kept: "kept",
		});
	});

	it("refuses connections to a killed server, and serves it again with its streams once it starts", async () => {
		await using n1 = await connectedTo("n1");
		await (
			await jetstreamManager(n1)
		).streams.add({
			name: "killed",
			subjects: ["killed.>"],
			num_replicas: 3,
		});
		await jetstream(n1).publish("killed.kept", "kept");
		const killedUrl = await cluster.url("n2");
		await cluster.kill("n2");
		const whileKilled = await rejectionOf(
			connect({ servers: killedUrl, reconnect: false, timeout: 1_000 }),
		);
		const exitCode = await cluster.exitCode("n2");

		await cluster.start("n2");

		await using n2 = await connectedTo("n2");
		const kept = await (
			await jetstreamManager(n2)
		).streams.getMessage("killed", { seq: 1 });
		expect({
			whileKilled,
			exitCode,
			server: n2.info?.server_name,
			kept: kept?.string(),
		}).toEqual({
			whileKilled: expect.any(ConnectionError),
			exitCode: SIGKILL_EXIT_CODE,
			server: "n2",
			kept: "kept",
		});
	});

	it("holds a paused server's replies until it unpauses", async () => {
		await using nc = await connectedTo("n2");
		await cluster.pause("n2");

		const whilePaused = await nc
			.request("$JS.API.INFO", "", { timeout: 500 })
			.catch((error: unknown) => error);
		await cluster.unpause("n2");

		expect({
			whilePaused,
			afterwards: (
				await nc.request("$JS.API.INFO", "", { timeout: 5_000 })
			).json<{ type: string }>().type,
		}).toEqual({
			whilePaused: expect.any(TimeoutError),
			afterwards: "io.nats.jetstream.api.v1.account_info_response",
		});
	});
});
