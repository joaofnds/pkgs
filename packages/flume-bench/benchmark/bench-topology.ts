import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type BroadcastGrant,
	DeliveryMode,
	type ManifestTopicInput,
	Topic,
	TopologyManifest,
} from "@joaofnds/flume";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import {
	addressFor,
	type BrokerProbe as NatsBrokerProbe,
	type NatsRegistration,
	NatsStreamsBroker,
	NatsTopology,
	NatsTopologyAdmin,
	type NatsTopologyOptions,
} from "@joaofnds/flume-nats";
import {
	type ReclaimOptions,
	RedisAddresses,
	RedisStreamsBroker,
	type RedisStreamsBrokerOptions,
	type RedisTopologyReceipt,
} from "@joaofnds/flume-redis";
import {
	RedisTopologyOperator,
	redisBroadcastGrantOperator,
} from "@joaofnds/flume-redis/operator";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { createClient } from "redis";
import { eventually } from "../qualification/local-broker-lab";
import {
	initialBenchmarkGrant,
	singleBenchmarkPrimary,
} from "./bench-redis-fence";
import { redisDataCommands } from "./bench-redis-user";

const HOUR = 3_600_000;
const MIB = 1024 ** 2;

export type Declaration = ConstructorParameters<typeof TopologyManifest>[0];
export type BenchNatsConnection = {
	servers: string;
	user: string;
	pass: string;
	inboxPrefix?: string;
};
export type Deployment =
	| {
			system: "redis";
			declaration: Declaration;
			registration: RedisTopologyReceipt;
			reclaim?: Partial<ReclaimOptions>;
			broadcastGrants?: readonly BroadcastGrant[];
			runtimeUrl: string;
	  }
	| {
			system: "nats";
			declaration: Declaration;
			registration: NatsRegistration;
			profile: NatsTopologyOptions;
			runtime: BenchNatsConnection;
	  };

export interface ProvisionedFixture {
	readonly deployment: Deployment;
	prune(topic: Topic): Promise<void>;
	close(): Promise<void>;
}

export function declarationFor(
	topics: readonly ManifestTopicInput[],
): Declaration {
	return { generation: randomUUID(), topics };
}

export function openBroker(
	deployment: Deployment,
	readCount: number,
	consumerName?: string,
	instanceId?: string,
	natsProbe?: NatsBrokerProbe,
) {
	const manifest = new TopologyManifest(deployment.declaration);
	if (deployment.system === "nats")
		return new NatsStreamsBroker(
			{
				topology: new NatsTopology(
					manifest,
					deployment.registration,
					deployment.profile,
				),
				nats: deployment.runtime,
				concurrency: readCount,
				instanceId,
			},
			natsProbe,
		);
	return new RedisStreamsBroker(
		redisBrokerOptions(deployment, readCount, consumerName, instanceId),
	);
}

export function redisBrokerOptions(
	deployment: Extract<Deployment, { system: "redis" }>,
	readCount: number,
	consumerName?: string,
	instanceId?: string,
): RedisStreamsBrokerOptions {
	return {
		manifest: new TopologyManifest(deployment.declaration),
		registration: deployment.registration,
		broadcastGrants: deployment.broadcastGrants,
		reclaim: deployment.reclaim,
		redis: { url: deployment.runtimeUrl },
		readTimeout: 50,
		readCount,
		consumerName,
		instanceId,
		healthCheckInterval: HOUR,
	};
}

export async function provisionRedis(
	declaration: Declaration,
	runtimeUrl: string,
	adminUrl: string,
	reclaim?: Partial<ReclaimOptions>,
): Promise<ProvisionedFixture> {
	const manifest = new TopologyManifest(declaration);
	const addresses = new RedisAddresses(manifest.generation);
	const address = new URL(runtimeUrl),
		adminAddress = new URL(adminUrl);
	assert.match(
		process.env.COMPOSE_PROJECT_NAME ?? "",
		/^flume-lab-[a-f0-9-]+$/,
	);
	assert.equal(adminAddress.hostname, "127.0.0.1");
	assert.equal(adminAddress.host, process.env.FLUME_BENCH_REDIS);
	assert.equal(address.host, adminAddress.host);
	assert.equal(address.pathname, adminAddress.pathname);
	assert.equal(address.protocol, "redis:");
	assert.equal(adminAddress.protocol, "redis:");

	const replicated = process.env.FLUME_WORKLOAD_PROFILE === "replicated";
	const subscriptions = manifest.topics.flatMap((part) => part.subscriptions);
	const broadcast = subscriptions.filter(
		(member) => member.delivery === DeliveryMode.Broadcast,
	);
	assert.ok(
		broadcast.length <= 1,
		"the broadcast benchmark runs one stable member per fixture",
	);
	const streams = manifest.topics.flatMap((part) => [
		addresses.stream(part.topic),
		...part.subscriptions.map((member) => addresses.stream(member.parking)),
	]);
	const replays = subscriptions.map((member) =>
		addresses.replay(member.parking),
	);
	const parkingKeys = subscriptions.flatMap((member) => {
		const { hashes, strings } = addresses.parkingKeys(member);
		return [...hashes, ...strings];
	});
	const keys = [
		...parkingKeys,
		...replays,
		...replays.map((stream) => addresses.routeKey(stream)),
		addresses.seal,
		addresses.membershipRevision,
		...streams,
		...streams.map((stream) => addresses.routeKey(stream)),
		...subscriptions.map((member) =>
			addresses.specificationKey(
				addresses.group(member, member.instanceId ?? ""),
			),
		),
	];
	const principal = `bench-${randomUUID()}`;
	address.username = principal;
	address.password = randomUUID();
	const admin = () =>
		createClient({
			url: adminUrl,
			RESP: 2,
			disableOfflineQueue: true,
			socket: { reconnectStrategy: false, connectTimeout: 2000 },
		}).on("error", () => {});
	const client = admin();
	const cleanup = new AsyncDisposableStack();
	const dir = await mkdtemp(join(tmpdir(), "flume-redis-bench-"));
	cleanup.defer(() => rm(dir, { recursive: true }));
	try {
		const journal = DeploymentJournal.create(
				join(dir, "deployment"),
				"benchmark",
			),
			{ authority } = journal.status();
		cleanup.defer(async () => {
			if (client.isOpen) await client.close();
		});
		await client.connect();
		const runId = await singleBenchmarkPrimary(client, replicated ? 1 : 0);
		const marker = `bench:flume-fixture:${manifest.generation}`;
		let ownsData = false,
			ownsUser = false;
		cleanup.defer(async () => {
			const maint = client.isReady ? client : admin();
			try {
				if (!maint.isReady) await maint.connect();
				assert.equal(
					await singleBenchmarkPrimary(maint, replicated ? 1 : 0),
					runId,
				);
				if ((await maint.get(marker)) !== authority) return;
				if (ownsUser) await maint.sendCommand(["ACL", "DELUSER", principal]);
				await maint.unlink(ownsData ? [...keys, marker] : [marker]);
			} finally {
				if (maint !== client && maint.isOpen) await maint.close();
			}
		});
		assert.equal(
			await client.set(marker, authority, { condition: "NX" }),
			"OK",
			"fixture generation already in use",
		);
		assert.equal(
			await client.exists(keys),
			0,
			"fixture generation must start empty",
		);
		ownsData = true;
		const registration = await new RedisTopologyOperator(
			journal,
			client,
			manifest,
			reclaim,
		).provision();
		const grantUser = async (grant?: BroadcastGrant) => {
			assert.equal(
				await client.sendCommand(["ACL", "GETUSER", principal]),
				null,
			);
			ownsUser = true;
			await client.sendCommand([
				"ACL",
				"SETUSER",
				principal,
				"reset",
				"on",
				`>${address.password}`,
				addresses.aclPattern,
				...redisDataCommands,
				...addresses.parkingSelectors(grant ? broadcast : subscriptions),
				`(+xadd ${streams.map((stream) => `~${stream}`).join(" ")})`,
				...(grant
					? ["+acl|whoami", `(+setnx ~${addresses.claimKey(grant.issuanceId)})`]
					: []),
			]);
		};
		const grants: BroadcastGrant[] = [];
		if (broadcast.length) {
			const member = broadcast[0],
				group = addresses.group(member, member.instanceId ?? "");
			const fence = initialBenchmarkGrant(
				client,
				runId,
				member,
				addresses,
				async (grant) => {
					keys.push(
						addresses.activeGrantKey(group),
						addresses.issuedKey(grant.issuanceId),
						addresses.claimKey(grant.issuanceId),
						addresses.principalKey(principal),
					);
					await grantUser(grant);
				},
			);
			grants.push(
				await redisBroadcastGrantOperator(
					journal,
					client,
					manifest,
					registration,
					fence,
					reclaim,
				).issue(member, principal, journal.status().revision),
			);
		} else await grantUser();
		return {
			deployment: {
				system: "redis",
				declaration,
				registration,
				runtimeUrl: address.href,
				...(reclaim && { reclaim }),
				broadcastGrants: grants,
			},
			async prune(topic) {
				manifest.partition(topic);
				await client.sendCommand([
					"XTRIM",
					addresses.stream(topic),
					"MAXLEN",
					"~",
					"1000",
				]);
			},
			close: () => cleanup.disposeAsync(),
		};
	} catch (error) {
		try {
			await cleanup.disposeAsync();
		} catch (cleanupError) {
			throw new AggregateError(
				[error, cleanupError],
				"Redis benchmark setup and cleanup failed",
			);
		}
		throw error;
	}
}

export async function provisionNats(
	declaration: Declaration,
	runtime: BenchNatsConnection,
	adminOptions: BenchNatsConnection,
	liveBytes: number,
	parkingBytes = MIB,
): Promise<ProvisionedFixture> {
	const manifest = new TopologyManifest(declaration);
	const profile: NatsTopologyOptions = {
		profile:
			process.env.FLUME_WORKLOAD_PROFILE === "replicated"
				? "replicated"
				: "single-node-test",
		liveBytes,
		parkingBytes,
		ackWaitMs: 30_000,
	};
	const nc = await connect(adminOptions);
	const cleanup = new AsyncDisposableStack();
	cleanup.defer(() => nc.close());
	try {
		const manager = await eventually(() => jetstreamManager(nc));
		const admin = new NatsTopologyAdmin(manager, manifest, profile);
		const streams: NatsRegistration["streams"][number][] = [];
		const consumers: NatsRegistration["consumers"][number][] = [];
		const register = async (
			topic: Parameters<typeof admin.createStream>[0],
			role?: "replay" | "control",
		) => {
			const receipt = await admin.createStream(topic, randomUUID(), role);
			streams.push(receipt);
			cleanup.defer(async () => {
				await manager.streams.delete(receipt.stream);
			});
			return receipt;
		};
		for (const partition of manifest.topics) {
			const live = await register(partition.topic);
			for (const member of partition.subscriptions) {
				await register(member.parking);
				const replay = await register(member.parking, "replay");
				await register(member.parking, "control");
				for (const route of [live, replay]) {
					const intent = await admin.enrollmentIntent(
						member,
						route,
						randomUUID(),
					);
					consumers.push(await admin.createConsumer(member, intent));
				}
			}
		}
		let highestObserved = 0;
		const observeLiveStorage = async () => {
			let bytes = 0;
			for (const { topic } of manifest.topics) {
				const info = await manager.streams.info(
					addressFor(topic, manifest.generation).stream.name,
				);
				bytes += info.state.bytes;
			}
			highestObserved = Math.max(highestObserved, bytes);
		};
		return {
			deployment: {
				system: "nats",
				declaration,
				registration: { streams, consumers },
				profile,
				runtime,
			},
			async prune(topic) {
				manifest.partition(topic);
				const { stream, subject } = addressFor(topic, manifest.generation);
				await observeLiveStorage();
				await manager.streams.purge(stream.name, {
					filter: subject,
					keep: 1000,
				});
			},
			async close() {
				try {
					await observeLiveStorage();
					process.stderr.write(
						`JetStream fixture live bytes observed ${highestObserved}, live and replay reserved ${liveBytes * manifest.topics.length}, parking budget ${parkingBytes * manifest.topics.length}\n`,
					);
				} finally {
					await cleanup.disposeAsync();
				}
			},
		};
	} catch (error) {
		await cleanup.disposeAsync();
		throw error;
	}
}
