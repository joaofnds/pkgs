import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { SystemRandom } from "@joaofnds/flume";
import { NatsCluster, NatsClusterServer } from "@joaofnds/flume-test-support";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect, NatsConnection, TimeoutError } from "@nats-io/transport-node";

const CLUSTER_FILE = join(__dirname, "..", "cluster.yaml");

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

	it("serves a stopped server again once it starts", async () => {
		await cluster.stop("n3");

		await cluster.start("n3");

		await using nc = await connectedTo("n3");
		expect(nc.info?.server_name).toBe("n3");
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
