import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TopologyManifest } from "@joaofnds/flume";
import {
	addressFor,
	NatsTopology,
	natsReplayAddress,
} from "@joaofnds/flume-nats";
import { RedisAddresses } from "@joaofnds/flume-redis";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { PermissionViolationError } from "@nats-io/nats-core";
import { connect } from "@nats-io/transport-node";
import { createClient, RESP_TYPES } from "redis";
import {
	type Deployment,
	declarationFor,
	provisionNats,
	provisionRedis,
} from "../benchmark/bench-topology";
import { orders } from "../examples/order-service";
import { eventually, LocalBrokerLab } from "./local-broker-lab";

export const declaration = declarationFor([
	{
		name: orders.name,
		subscriptions: [
			{ name: "ship", startFrom: "beginning" },
			{ name: "audit", startFrom: "beginning" },
		],
	},
]);
const manifest = new TopologyManifest(declaration);
export const target = manifest.member(orders, { name: "ship" }),
	sibling = manifest.member(orders, { name: "audit" });
const generation = manifest.generation;
const natsTarget = natsReplayAddress(target, generation);
const source = addressFor(target.parking, generation);
const nodes = ["nats-a", "nats-b", "nats-c"];
export const windowMs = 4000;
interface Placement {
	position: string;
	at: number;
	body: Buffer;
}
export interface Stored extends Placement {
	replayId: string;
}
export interface ReplayFixture {
	deployment: Deployment;
	relay: Deployment;
	brokerVersion: string;
	replicas: number;
	original(): Promise<{ live: Placement; parked: Placement }>;
	removeSource(position: string): Promise<void>;
	records(): Promise<Stored[]>;
	siblingPositions(): Promise<number>;
	now(): Promise<number>;
}
export async function startLab(
	directory: string,
	cleanup: AsyncDisposableStack,
) {
	const lab = await LocalBrokerLab.local(),
		runtime = randomUUID(),
		relay = randomUUID();
	process.env.FLUME_BENCH_RUNTIME_PASSWORD = runtime;
	process.env.FLUME_WORKLOAD_PROFILE = "replicated";
	process.env.COMPOSE_PROJECT_NAME = lab.project;
	const users = join(directory, "users.conf"),
		overlay = join(directory, "compose.json");
	const authorization = {
		users: [
			{ user: "admin", password: lab.password },
			{
				user: "consumer",
				password: runtime,
				permissions: {
					publish: [
						"flume_v3.*.live.>",
						"flume_v3.*.parking.>",
						"flume_v3.*.control.>",
						"$JS.API.INFO",
						"$JS.API.STREAM.INFO.*",
						"$JS.API.STREAM.MSG.GET.*",
						"$JS.API.CONSUMER.INFO.*.*",
						"$JS.API.CONSUMER.MSG.NEXT.*.*",
						"$JS.ACK.>",
					],
					subscribe: ["_INBOX.CONSUMER.>"],
				},
			},
			{
				user: "ship-relay",
				password: relay,
				permissions: {
					publish: [
						"$JS.API.INFO",
						`$JS.API.STREAM.INFO.${source.stream.name}`,
						`$JS.API.STREAM.MSG.GET.${source.stream.name}`,
						`$JS.API.STREAM.INFO.${natsTarget.stream.name}`,
						"$JS.API.CONSUMER.INFO." +
							natsTarget.stream.name +
							"." +
							natsTarget.durable,
						natsTarget.subject,
					],
					subscribe: ["_INBOX.RELAY.>"],
				},
			},
		],
	};
	await writeFile(users, JSON.stringify({ authorization }), { mode: 0o600 });
	await writeFile(
		overlay,
		JSON.stringify({
			services: Object.fromEntries(
				nodes.map((n) => [
					n,
					{
						volumes: [
							{
								type: "bind",
								source: users,
								target: "/etc/nats/nats-bench-users.conf",
								read_only: true,
							},
						],
					},
				]),
			),
		}),
	);
	const compose = (...args: string[]) =>
		lab.docker(
			"compose",
			"-p",
			lab.project,
			"-f",
			"qualification/workload-compose.yaml",
			"-f",
			overlay,
			...args,
		);
	cleanup.defer(() =>
		compose("down", "--volumes", "--timeout", "2").then(() => {}),
	);
	await compose("up", "-d", "--wait", "--wait-timeout", "45");
	const [redis, replica, nats] = await Promise.all([
		compose("port", "primary", "6379"),
		compose("port", "replica", "6379"),
		compose("port", "nats-a", "4222"),
	]);
	for (const endpoint of [redis, replica, nats])
		assert.match(endpoint, /^127\.0\.0\.1:\d+$/);
	process.env.FLUME_BENCH_REDIS = redis;
	const redisUrl = new URL(`redis://${redis}`);
	redisUrl.password = lab.password;
	return {
		redis: redisUrl,
		replica,
		nats: `nats://${nats}`,
		password: lab.password,
		runtime,
		relay,
	};
}
type Lab = Awaited<ReturnType<typeof startLab>>;

export async function redisFixture(
	lab: Lab,
	cleanup: AsyncDisposableStack,
): Promise<ReplayFixture> {
	const admin = createClient({
		url: lab.redis.href,
		RESP: 2,
		socket: { reconnectStrategy: false },
	});
	await admin.connect();
	cleanup.defer(() => admin.close());
	await eventually(async () =>
		assert.match(await admin.info("replication"), /^slave0:.*state=online/m),
	);
	const f = await provisionRedis(declaration, lab.redis.href, lab.redis.href);
	cleanup.defer(() => f.close());
	assert.equal(f.deployment.system, "redis");
	const keys = new RedisAddresses(generation),
		replay = keys.replay(target.parking),
		other = keys.replay(sibling.parking),
		original = keys.stream(target.parking);
	const principal = "ship-relay",
		relay = new URL(lab.redis.href);
	relay.username = principal;
	relay.password = lab.relay;
	await admin.sendCommand([
		"ACL",
		"SETUSER",
		principal,
		"reset",
		"on",
		`>${lab.relay}`,
		"+ping",
		"+hello",
		"+client|setname",
		"+client|setinfo",
		"+acl|whoami",
		`(+get +type +xinfo|groups ${keys.aclPattern})`,
		`(+xrange ~${original})`,
		`(+xadd ~${replay})`,
	]);
	cleanup.defer(() =>
		admin.sendCommand(["ACL", "DELUSER", principal]).then(() => {}),
	);
	const scoped = createClient({
		url: relay.href,
		RESP: 2,
		socket: { reconnectStrategy: false },
	});
	await scoped.connect();
	try {
		for (const destination of [other, keys.stream(orders)])
			await assert.rejects(
				scoped.xAdd(destination, "*", { payload: "denied" }),
				/NOPERM/,
			);
	} finally {
		await scoped.close();
	}
	const replicaUrl = new URL(lab.redis.href);
	replicaUrl.host = lab.replica;
	const replica = createClient({
		url: replicaUrl.href,
		RESP: 2,
		socket: { reconnectStrategy: false },
	});
	await replica.connect();
	cleanup.defer(() => replica.close());
	const binary = admin.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer });
	const witness = replica.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer });
	const version = /^redis_version:([^\r\n]+)/m.exec(
		await admin.info("server"),
	)?.[1];
	assert.ok(version);
	return {
		deployment: f.deployment,
		relay: { ...f.deployment, runtimeUrl: relay.href },
		brokerVersion: version,
		replicas: 2,
		async original() {
			const point = async (stream: string) => {
				const rows = await binary.xRange(stream, "-", "+", { COUNT: 2 });
				assert.ok(rows && rows.length === 1);
				await eventually(async () =>
					assert.deepEqual(
						await witness.xRange(stream, "-", "+", { COUNT: 2 }),
						rows,
					),
				);
				const [row] = rows;
				return {
					position: String(row.id),
					at: Number(String(row.id).split("-")[0]),
					body: row.message.payload,
				};
			};
			return {
				live: await point(keys.stream(orders)),
				parked: await point(original),
			};
		},
		async removeSource(id) {
			assert.equal(await admin.xDel(original, id), 1);
		},
		async records() {
			const primary = await binary.xRange(replay, "-", "+", { COUNT: 4 });
			await eventually(async () =>
				assert.deepEqual(
					await witness.xRange(replay, "-", "+", { COUNT: 4 }),
					primary,
				),
			);
			return (primary ?? []).map((row) => ({
				position: String(row.id),
				at: Number(String(row.id).split("-")[0]),
				body: row.message.payload,
				replayId: String(row.message.replayId),
			}));
		},
		async siblingPositions() {
			const count = await admin.xLen(other);
			assert.equal(await replica.xLen(other), count);
			return count ?? -1;
		},
		async now() {
			const [s, us] = await admin.sendCommand<string[]>(["TIME"]);
			return Number(s) * 1000 + Math.floor(Number(us) / 1000);
		},
	};
}
export async function natsFixture(
	lab: Lab,
	cleanup: AsyncDisposableStack,
): Promise<ReplayFixture> {
	const adminLogin = { servers: lab.nats, user: "admin", pass: lab.password },
		runtime = {
			servers: lab.nats,
			user: "consumer",
			pass: lab.runtime,
			inboxPrefix: "_INBOX.CONSUMER",
		},
		relay = {
			servers: lab.nats,
			user: "ship-relay",
			pass: lab.relay,
			inboxPrefix: "_INBOX.RELAY",
		};
	const f = await provisionNats(declaration, runtime, adminLogin, 2 ** 20);
	cleanup.defer(() => f.close());
	assert.equal(f.deployment.system, "nats");
	const admin = await connect(adminLogin);
	cleanup.defer(() => admin.close());
	const manager = await jetstreamManager(admin),
		topology = new NatsTopology(
			manifest,
			f.deployment.registration,
			f.deployment.profile,
		),
		other = natsReplayAddress(sibling, generation);
	await eventually(async () => {
		const info = await topology.inspectStream(
			manager,
			target.parking,
			"replay",
		);
		assert.equal(info.config.num_replicas, 3);
		assert.equal(
			info.cluster?.replicas?.filter((r) => r.current && !r.offline).length,
			2,
		);
	});
	const liveAddress = addressFor(orders, generation);
	for (const name of [natsTarget.stream.name, liveAddress.stream.name]) {
		const config = await manager.streams.update(name, {
			duplicate_window: windowMs * 1e6,
		});
		assert.equal(config.config.duplicate_window, windowMs * 1e6);
	}
	const denied = await connect(relay);
	const refusals = new Set<string>();
	const notices = (async () => {
		for await (const status of denied.status()) {
			if (
				status.type === "error" &&
				status.error instanceof PermissionViolationError &&
				status.error.operation === "publish"
			)
				refusals.add(status.error.subject);
		}
	})();
	try {
		for (const destination of [
			other.subject,
			addressFor(orders, generation).subject,
		]) {
			const deniedWrite = jetstream(denied).publish(
				destination,
				Uint8Array.of(1),
				{ timeout: 500, retries: 1 },
			);
			await assert.rejects(deniedWrite);
			await eventually(async () =>
				assert.ok(
					refusals.has(destination),
					"scoped NATS user missing native permission refusal",
				),
			);
		}
		assert.equal(
			(await manager.streams.info(other.stream.name)).state.messages,
			0,
		);
		assert.equal(
			(await manager.streams.info(addressFor(orders, generation).stream.name))
				.state.messages,
			0,
		);
	} finally {
		await denied.close();
		await notices;
	}
	const version = admin.info?.version;
	assert.ok(version);
	return {
		deployment: f.deployment,
		relay: { ...f.deployment, runtime: relay },
		brokerVersion: version,
		replicas: 3,
		async original() {
			const point = async (address: typeof source) => {
				const info = await manager.streams.info(address.stream.name);
				assert.equal(info.state.messages, 1);
				const message = await manager.streams.getMessage(address.stream.name, {
					seq: info.state.first_seq,
				});
				assert.ok(message && message.subject === address.subject);
				return {
					position: String(message.seq),
					at: message.time.getTime(),
					body: Buffer.from(message.data),
				};
			};
			return { live: await point(liveAddress), parked: await point(source) };
		},
		async removeSource() {
			const original = (await manager.streams.info(source.stream.name)).config;
			await manager.streams.update(source.stream.name, {
				max_age: 100_000_000,
				duplicate_window: 100_000_000,
			});
			await eventually(async () =>
				assert.equal(
					(await manager.streams.info(source.stream.name)).state.messages,
					0,
				),
			);
			await manager.streams.update(source.stream.name, {
				max_age: original.max_age,
				duplicate_window: original.duplicate_window,
			});
		},
		async records() {
			const state = (await manager.streams.info(natsTarget.stream.name)).state;
			assert.ok(state.last_seq <= 3);
			const rows = [];
			for (let seq = 1; seq <= state.last_seq; seq++) {
				const m = await manager.streams.getMessage(natsTarget.stream.name, {
					seq,
				});
				assert.ok(m && m.subject === natsTarget.subject && m.seq === seq);
				assert.equal(m.header.has("Nats-Msg-Id"), false);
				const ids = m.header.values("Flume-Replay-Id");
				assert.equal(ids.length, 1);
				rows.push({
					position: String(seq),
					at: m.time.getTime(),
					body: Buffer.from(m.data),
					replayId: ids[0],
				});
			}
			return rows;
		},
		async siblingPositions() {
			return (await manager.streams.info(other.stream.name)).state.messages;
		},
		async now() {
			return Date.parse(
				(await manager.streams.info(natsTarget.stream.name)).ts ?? "",
			);
		},
	};
}
