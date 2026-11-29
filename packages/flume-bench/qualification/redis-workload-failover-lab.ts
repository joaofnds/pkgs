import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Envelope, TopologyManifest } from "@joaofnds/flume";
import { RedisAddresses } from "@joaofnds/flume-redis";
import { createClient, RESP_TYPES } from "redis";
import { redisAdminUrl } from "../benchmark/bench-endpoints";
import { redisDataCommands } from "../benchmark/bench-redis-user";
import { attachedWorkloadProject, eventually } from "./local-broker-lab";

export type Client = Awaited<ReturnType<typeof connect>>;
export async function connect(url: string) {
	const client = createClient({
		url,
		RESP: 2,
		disableOfflineQueue: true,
		socket: { reconnectStrategy: false, connectTimeout: 1500 },
		commandOptions: { timeout: 6000 },
	});
	client.on("error", () => {});
	try {
		await client.connect();
		return client;
	} catch (error) {
		if (client.isOpen) client.destroy();
		throw error;
	}
}

export async function openLab() {
	const { compose, docker, port } = await attachedWorkloadProject();
	const replica = process.env.FLUME_BENCH_REPLICA;
	assert.ok(replica && /^127\.0\.0\.1:\d+$/.test(replica));
	const url = new URL(redisAdminUrl);
	url.host = replica;
	const addresses = { primary: redisAdminUrl, replica: url.href };
	async function identify(node: "primary" | "replica") {
		const id = await compose("ps", "-q", node);
		assert.match(id, /^[a-f0-9]{64}$/);
		const volume = await docker(
			"inspect",
			"--format",
			'{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}',
			id,
		);
		assert.match(volume, /^[a-f0-9]{64}$/);
		const published = await docker("port", id, "6379/tcp");
		assert.match(published, /^127\.0\.0\.1:\d+$/);
		return { id, volume, published };
	}
	async function endpoint(node: "primary" | "replica") {
		const { id, volume, published } = await identify(node);
		const address = new URL(addresses[node]);
		assert.ok(
			address.host === published && published === (await port(node, 6379)),
			"Redis address differs from published service port",
		);
		return { id, volume, address: address.href };
	}
	const primary = await endpoint("primary"),
		secondary = await endpoint("replica");
	assert.notEqual(primary.volume, secondary.volume);
	return {
		compose,
		docker,
		async reopenPrimary() {
			const { id, volume, published } = await identify("primary");
			assert.equal(id, primary.id, "restarted primary container changed");
			assert.equal(volume, primary.volume, "restarted primary volume changed");
			const address = new URL(primary.address);
			address.host = published;
			return { id, volume, address: address.href };
		},
		primary,
		replica: secondary,
	};
}
export async function profile(client: Client) {
	const settings = await client.configGet([
		"appendonly",
		"appendfsync",
		"maxmemory",
		"maxmemory-policy",
	]);
	assert.deepEqual(
		{ ...settings },
		{
			appendonly: "yes",
			appendfsync: "always",
			maxmemory: String(1024 ** 3),
			"maxmemory-policy": "noeviction",
		},
	);
	const parse = (s: string) =>
		Object.fromEntries(
			s
				.split(/\r?\n/)
				.filter((l) => l.includes(":"))
				.map((l) => l.split(":", 2)),
		);
	const { run_id, redis_version } = parse(await client.info("server"));
	assert.match(run_id, /^[a-f0-9]{40}$/);
	const r = parse(await client.info("replication"));
	return {
		runId: run_id,
		version: redis_version,
		settings,
		role: r.role,
		offset: Number(r.master_repl_offset),
		masterLink: r.master_link_status,
		replicas: Number(r.connected_slaves),
		replica: r.slave0,
	};
}
export async function barrier(primary: Client, replica: Client) {
	await eventually(async () => {
		const [p, r] = await Promise.all([profile(primary), profile(replica)]);
		assert.equal(p.role, "master");
		assert.equal(p.replicas, 1);
		assert.match(p.replica, /state=online/);
		assert.equal(r.role, "slave");
		assert.equal(r.masterLink, "up");
	});
	// WAITAOF follows this connection's last write. Append an operator witness
	// after independent producer/worker writes so the barrier covers their AOF.
	const key = `flume-lab:workload-failover:${process.env.COMPOSE_PROJECT_NAME}`,
		token = randomUUID();
	assert.equal(
		await primary.sendCommand(["SET", key, token, "EX", "600"]),
		"OK",
	);
	assert.deepEqual(
		await primary.sendCommand(["WAITAOF", "1", "1", "5000"]),
		[1, 1],
	);
	assert.equal(await replica.get(key), token);
}
export async function runtime(
	client: Client,
	adminUrl: string,
	manifest: TopologyManifest,
) {
	const addr = new RedisAddresses(manifest.generation);
	const partition = manifest.topics[0],
		parking = partition.subscriptions.map((m) => addr.parkingState(m.parking));
	const streams = [
		addr.stream(partition.topic),
		...partition.subscriptions.map((m) => addr.stream(m.parking)),
	];
	const url = new URL(adminUrl);
	url.username = `workload-${randomUUID()}`;
	url.password = randomUUID();
	assert.equal(
		await client.sendCommand(["ACL", "GETUSER", url.username]),
		null,
	);
	await client.sendCommand([
		"ACL",
		"SETUSER",
		url.username,
		"reset",
		"on",
		`>${url.password}`,
		addr.aclPattern,
		...redisDataCommands,
		`(+hget +hmget +hset +hdel +hsetnx ${parking.map((k) => `~${k}`).join(" ")})`,
		`(+get +set +del ${parking.flatMap((k) => [`~${k}:attempt`, `~${k}:slot:*`]).join(" ")})`,
		`(+xadd ${streams.map((k) => `~${k}`).join(" ")})`,
	]);
	return url;
}
export async function inventory(client: Client, stream: string) {
	const binary = client.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer });
	const rows = await binary.sendCommand<[Buffer, Buffer[]][]>([
		"XRANGE",
		stream,
		"-",
		"+",
		"COUNT",
		"4001",
	]);
	assert.ok(rows.length <= 4000, "bounded failover inventory exceeded");
	assert.equal(rows.length, await client.xLen(stream));
	return rows.map(([pos, fields]) => {
		assert.equal(fields.length, 2);
		assert.equal(fields[0].toString(), "payload");
		const frame = fields[1],
			envelope = Envelope.parse(frame),
			id = Number(envelope.id.value);
		assert.equal(envelope.id.producer, "ingress");
		assert.ok(
			Number.isSafeInteger(id) && id > 0 && String(id) === envelope.id.value,
		);
		return {
			position: pos.toString(),
			id,
			frame,
			payload: Buffer.from(envelope.payload),
		};
	});
}
export async function denyOld(client: Client, endpoint: string, old: URL) {
	await client.sendCommand(["ACL", "DELUSER", old.username]);
	assert.equal(
		await client.sendCommand(["ACL", "GETUSER", old.username]),
		null,
	);
	const denied = new URL(endpoint);
	denied.username = old.username;
	denied.password = old.password;
	await assert.rejects(async () => {
		const stale = await connect(denied.href);
		try {
			await stale.ping();
		} finally {
			stale.destroy();
		}
	}, /WRONGPASS|invalid username-password/i);
}
