import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { TopologyManifest } from "@joaofnds/flume";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import { addressFor } from "@joaofnds/flume-nats";
import { NatsTopologyOperator } from "@joaofnds/flume-nats/operator";
import { RedisAddresses } from "@joaofnds/flume-redis";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { createClient, RESP_TYPES } from "redis";
import { FaultProxy } from "../../flume-test-support/src/fault-proxy";
import {
	natsAdmin,
	natsRuntime,
	redisAdminUrl,
	redisUrl,
} from "../benchmark/bench-endpoints";
import {
	type Declaration,
	type Deployment,
	declarationFor,
	provisionRedis,
} from "../benchmark/bench-topology";
import { reportFailure } from "./failure-report";
import { recordObservation } from "./observations";

async function quickstart(
	directory: string,
	deployment: Deployment & { lostReply?: string },
	node: string,
	example = "packed-quickstart.cjs",
) {
	const output = await new Promise<string>((resolve, reject) => {
		const child = execFile(
			node,
			[example],
			{
				cwd: directory,
				env: { PATH: process.env.PATH },
				timeout: 90000,
				maxBuffer: 1024 * 1024,
			},
			(error, stdout, stderr) => {
				const password =
					deployment.system === "redis"
						? new URL(deployment.runtimeUrl).password
						: deployment.runtime.pass;
				for (const secret of [password, natsAdmin.pass, natsRuntime.pass]) {
					if (stdout.includes(secret) || stderr.includes(secret)) {
						reject(
							new Error(
								"application diagnostic disclosed a fixture credential",
							),
						);
						return;
					}
				}
				process.stderr.write(stderr);
				if (error) {
					process.stdout.write(stdout);
					reject(
						new Error(
							`packed quickstart failed (${error.code ?? error.signal})`,
						),
					);
				} else resolve(stdout);
			},
		);
		assert.ok(child.stdin);
		child.stdin.on("error", reject);
		child.stdin.end(JSON.stringify(deployment));
	});

	for (const line of output.split("\n"))
		if (line) recordObservation(JSON.parse(line));
}
async function lostPublishReply(
	directory: string,
	deployment: Deployment,
	node: string,
) {
	const marker = `packed-reply-${randomUUID()}`;
	const manifest = new TopologyManifest(deployment.declaration);
	const topic = manifest.topics[0].topic;
	const address =
		deployment.system === "redis"
			? deployment.runtimeUrl
			: deployment.runtime.servers;
	await using proxy = await FaultProxy.start(address);
	let markerObserved = false;
	void proxy.dropRepliesAfter(marker).then(() => {
		markerObserved = true;
	});
	const via = new URL(proxy.url);
	const original = new URL(address);
	via.username = original.username;
	via.password = original.password;
	const proxied =
		deployment.system === "redis"
			? { ...deployment, runtimeUrl: via.href, lostReply: marker }
			: {
					...deployment,
					runtime: { ...deployment.runtime, servers: via.href },
					lostReply: marker,
				};
	await quickstart(directory, proxied, node);
	assert.ok(markerObserved, "broker proxy never saw marked publish");
	if (deployment.system === "redis") {
		const inspect = createClient({
			url: redisAdminUrl,
			RESP: 2,
		}).withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer });
		try {
			await inspect.connect();
			const rows = await inspect.xRevRange(
				new RedisAddresses(manifest.generation).stream(topic),
				"+",
				"-",
				{ COUNT: 1 },
			);
			assert.ok(
				rows?.[0]?.message.payload.includes(Buffer.from(marker)),
				"marked frame missing from Redis",
			);
		} finally {
			if (inspect.isOpen) await inspect.close();
		}
	} else {
		const inspect = await connect(natsAdmin);
		try {
			const manager = await jetstreamManager(inspect);
			const { stream, subject } = addressFor(topic, manifest.generation);
			const stored = await manager.streams.getMessage(stream.name, {
				last_by_subj: subject,
			});
			assert.ok(
				stored && Buffer.from(stored.data).includes(Buffer.from(marker)),
				"marked frame missing from JetStream",
			);
		} finally {
			await inspect.close();
		}
	}
}
async function natsFixture(declaration: Declaration) {
	const cleanup = new AsyncDisposableStack();
	try {
		const dir = await mkdtemp(join(tmpdir(), "flume-quickstart-operator-"));
		cleanup.defer(() => rm(dir, { recursive: true, force: true }));
		const journal = DeploymentJournal.create(join(dir, "deployment"), "orders");
		const connection = await connect(natsAdmin);
		cleanup.defer(() => connection.close());
		const manager = await jetstreamManager(connection);
		const profile = {
			profile:
				process.env.FLUME_WORKLOAD_PROFILE === "replicated"
					? ("replicated" as const)
					: ("single-node-test" as const),
			liveBytes: 32 * 1024 ** 2,
			parkingBytes: 1024 ** 2,
		};
		const registration = await new NatsTopologyOperator(
			journal,
			manager,
			new TopologyManifest(declaration),
			profile,
		).provision();
		for (const { stream } of registration.streams)
			cleanup.defer(async () => {
				await manager.streams.delete(stream);
			});
		return {
			deployment: {
				system: "nats" as const,
				declaration,
				registration,
				profile,
				runtime: natsRuntime,
			},
			close: () => cleanup.disposeAsync(),
		};
	} catch (error) {
		await cleanup.disposeAsync();
		throw error;
	}
}
function checkedReceipt(deployment: Deployment, useCase: string) {
	assert.match(deployment.registration.authority ?? "", /^[a-f0-9-]+$/);
	recordObservation({
		type: "packed-provision",
		node: process.version,
		adapter: deployment.system,
		operator:
			deployment.system === "redis"
				? "RedisTopologyOperator"
				: "NatsTopologyOperator",
		useCase,
		generation: deployment.declaration.generation,
		authority: deployment.registration.authority,
	});
}
async function run() {
	const consumer = realpathSync(process.cwd()),
		node = process.execPath;
	for (const name of [
		"@joaofnds/flume",
		"@joaofnds/flume/operator",
		"@joaofnds/flume-nats",
		"@joaofnds/flume-nats/operator",
		"@joaofnds/flume-redis",
		"@joaofnds/flume-redis/operator",
	]) {
		assert.ok(
			realpathSync(require.resolve(name)).startsWith(
				join(consumer, "node_modules") + sep,
			),
			`public entry must resolve from the clean install: ${name}`,
		);
	}
	const selected = process.env.FLUME_PACKED_BACKEND;
	assert.ok(
		selected === undefined || selected === "redis" || selected === "nats",
	);
	assert.ok(
		!process.env.FLUME_RELEASE_ARCHIVES || !selected,
		"release qualification requires both backends",
	);
	for (const backend of ["redis", "nats"] as const) {
		if (selected && backend !== selected) continue;

		for (const effects of [["ship"], ["ship", "audit"]]) {
			const declaration = declarationFor([
				{
					name: "orders.placed",
					subscriptions: effects.map((name) => ({
						name,
						namespace: "orders",
						...(effects.length > 1 && {
							execution: { workload: "service-event" as const },
						}),
					})),
				},
			]);
			const fixture =
				backend === "redis"
					? await provisionRedis(declaration, redisUrl, redisAdminUrl)
					: await natsFixture(declaration);
			try {
				await quickstart(consumer, fixture.deployment, node);
				if (effects.length === 1)
					await lostPublishReply(consumer, fixture.deployment, node);
				checkedReceipt(
					fixture.deployment,
					effects.length === 1 ? "job" : "service-event",
				);
			} finally {
				await fixture.close();
			}
		}
		const declaration = declarationFor([
			{
				name: "tuned",
				subscriptions: [
					{
						name: "ship",
						namespace: "orders",
						...(backend === "nats" && { hookRevision: "retry-v1" }),
					},
				],
			},
		]);
		const fixture =
			backend === "redis"
				? await provisionRedis(declaration, redisUrl, redisAdminUrl, {
						minIdleTime: 42000,
					})
				: await natsFixture(declaration);
		try {
			await quickstart(consumer, fixture.deployment, node, "packed-tuning.cjs");
			checkedReceipt(fixture.deployment, "tuned");
		} finally {
			await fixture.close();
		}
	}
}
void run().catch(reportFailure);
