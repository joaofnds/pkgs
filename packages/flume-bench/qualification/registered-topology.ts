import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TopologyManifest } from "@joaofnds/flume";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import { addressFor, NatsTopology } from "@joaofnds/flume-nats";
import {
	NatsRetentionOperator,
	NatsTopologyOperator,
} from "@joaofnds/flume-nats/operator";
import { RedisAddresses } from "@joaofnds/flume-redis";
import {
	RedisRetentionOperator,
	RedisTopologyOperator,
} from "@joaofnds/flume-redis/operator";
import {
	JetStreamApiCodes,
	jetstream,
	jetstreamManager,
} from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { createClient } from "redis";
import { qualifyJetStreamPressure } from "./jetstream-pressure";
import { eventually, LocalBrokerLab } from "./local-broker-lab";
import { qualifyRedisRetentionIncidents } from "./redis-retention-incident";

const manifest = new TopologyManifest({
	generation: "local-qualification",
	topics: [{ name: "jobs", subscriptions: [{ name: "worker" }] }],
});
const partition = manifest.topics[0];
const member = partition.subscriptions[0];

function jobEffects(root: string, broker: string) {
	const db = new DatabaseSync(join(root, `${broker}-jobs.sqlite`));
	db.exec(
		"CREATE TABLE jobs (membership TEXT, position TEXT, job TEXT NOT NULL, PRIMARY KEY(membership,position)) STRICT",
	);
	return db;
}

async function redis(lab: LocalBrokerLab, root: string) {
	const endpoint = await lab.compose(
		"-f",
		"qualification/topology-ports.yaml",
		"port",
		"primary",
		"6379",
	);
	assert.match(endpoint, /^127\.0\.0\.1:\d+$/);
	const client = createClient({
		url: `redis://${endpoint}`,
		password: lab.password,
		RESP: 2,
		socket: { connectTimeout: 2000, reconnectStrategy: false },
	});
	client.on("error", () => {});
	await client.connect();
	try {
		await eventually(async () => {
			const state = await lab.compose(
				"exec",
				"-T",
				"replica",
				"redis-cli",
				"--raw",
				"INFO",
				"replication",
			);
			assert.match(state, /master_link_status:up\b/);
		});
		const path = join(root, "redis");
		const owner = new RedisTopologyOperator(
			DeploymentJournal.create(path, "redis"),
			client,
			manifest,
		);
		await owner.provisionRoutes();
		const addresses = new RedisAddresses(manifest.generation);
		const stream = addresses.stream(partition.topic);
		const group = addresses.group(member, "");
		const old = await client.xAdd(stream, "*", { event: "historical" });
		assert.equal(await owner.enroll(member), old);
		const offline = await client.xAdd(stream, "*", { event: "while-offline" });
		const reopened = new RedisTopologyOperator(
			DeploymentJournal.open(path, "redis"),
			client,
			manifest,
		);
		const registration = await reopened.provision();
		const fresh = await client.xReadGroup(
			group,
			"returning",
			{ key: stream, id: ">" },
			{ COUNT: 2 },
		);
		assert.deepEqual(
			fresh?.[0].messages.map((msg) => msg.id),
			[offline],
		);
		assert.equal(fresh?.[0].messages[0].message.event, "while-offline");
		using effects = jobEffects(root, "redis");
		const membership = JSON.stringify([registration.revision, group, old]);
		effects
			.prepare("INSERT INTO jobs VALUES (?,?,?)")
			.run(membership, offline, fresh[0].messages[0].message.event);
		assert.equal(await client.xAck(stream, group, offline), 1);
		const sentinel = await client.xAdd(stream, "*", { event: "unread" });
		const journal = DeploymentJournal.open(path, "redis");
		const blocked = new RedisRetentionOperator(
			journal,
			client,
			manifest,
			registration,
			{
				before: async () => undefined,
			},
		);
		assert.equal(
			(await blocked.trim(partition.topic, journal.status().revision)).state,
			"pinned",
		);
		assert.equal(await client.xLen(stream), 3);
		const retention = new RedisRetentionOperator(
			journal,
			client,
			manifest,
			registration,
			{
				before: async ({
					registration: saved,
					member: declared,
					enrolledAt,
				}) => {
					const key = JSON.stringify([
						saved.revision,
						addresses.group(declared, ""),
						enrolledAt,
					]);
					const entitled = await client.xRange(
						stream,
						`(${enrolledAt}`,
						`(${sentinel}`,
					);
					assert.ok(entitled);
					assert.deepEqual(
						entitled.map(({ id }) => id),
						[offline],
					);
					for (const { id, message } of entitled) {
						if (
							!effects
								.prepare(
									"SELECT 1 FROM jobs WHERE membership=? AND position=? AND job=?",
								)
								.get(key, id, message.event)
						)
							return id;
					}
					return sentinel;
				},
			},
		);
		const trimmed = await retention.trim(
			partition.topic,
			journal.status().revision,
		);
		assert.equal(trimmed.removed, 2);
		assert.deepEqual(
			(await client.xRange(stream, "-", "+"))?.map(({ id }) => id),
			[sentinel],
		);
		await reopened.provision();
		assert.equal((await client.xPending(stream, group)).pending, 0);
		const retained = await client.xReadGroup(
			group,
			"returning",
			{ key: stream, id: ">" },
			{ COUNT: 1 },
		);
		assert.deepEqual(
			retained?.[0].messages.map((entry) => entry.id),
			[sentinel],
		);
		assert.equal(await client.sendCommand(["WAIT", "1", "5000"]), 1);
		const other = new RedisTopologyOperator(
			DeploymentJournal.create(join(root, "other-redis"), "redis"),
			client,
			manifest,
		);
		await assert.rejects(other.provision(), { reason: "refused" });
		assert.equal(await client.xGroupDestroy(stream, group), 1);
		await assert.rejects(reopened.provision(), { reason: "missing-topology" });
		assert.equal((await client.xInfoGroups(stream)).length, 0);
		return {
			enrollment: old,
			offline,
			settled: 1,
			trimmed: trimmed.removed,
			unread: sentinel,
			journalRevision: DeploymentJournal.open(path, "redis").status().revision,
		};
	} finally {
		await client.close();
	}
}

async function nats(lab: LocalBrokerLab, root: string) {
	const servers = await Promise.all(
		["nats-a", "nats-b", "nats-c"].map((node) =>
			lab.compose("port", node, "4222"),
		),
	);
	const nc = await connect({
		servers,
		user: "operator",
		pass: lab.password,
		ignoreClusterUpdates: true,
		timeout: 2000,
	});
	try {
		const js = jetstream(nc);
		const jsm = await eventually(() => jetstreamManager(nc, { timeout: 2000 }));
		const path = join(root, "jetstream");
		const options = { liveBytes: 1024 ** 2, parkingBytes: 1024 ** 2 };
		const owner = new NatsTopologyOperator(
			DeploymentJournal.create(path, "jetstream"),
			jsm,
			manifest,
			options,
		);
		const receipt = await eventually(() =>
			owner.registerStream(partition.topic),
		);
		const { subject } = addressFor(partition.topic, manifest.generation);
		const old = await js.publish(subject, "historical");
		const enrolled = await owner.enroll(member);
		assert.equal(enrolled.startSequence, old.seq + 1);
		const offline = await js.publish(subject, "while-offline");
		const reopened = new NatsTopologyOperator(
			DeploymentJournal.open(path, "jetstream"),
			jsm,
			manifest,
			options,
		);
		const registered = await reopened.provision();
		const durable = await js.consumers.get(receipt.stream, enrolled.durable);
		const delivery = await durable.next({ expires: 3000 });
		assert.ok(delivery);
		assert.equal(delivery.seq, offline.seq);
		assert.equal(delivery.string(), "while-offline");
		using effects = jobEffects(root, "jetstream");
		const membership = JSON.stringify([
			enrolled.stream.created,
			enrolled.created,
			enrolled.operationId,
		]);
		effects
			.prepare("INSERT INTO jobs VALUES (?,?,?)")
			.run(membership, String(delivery.seq), delivery.string());
		assert.ok(await delivery.ackAck({ timeout: 2000 }));
		const sentinel = await js.publish(subject, "unread");
		const journal = DeploymentJournal.open(path, "jetstream");
		const topology = new NatsTopology(manifest, registered, options);
		const blocked = new NatsRetentionOperator(journal, jsm, topology, {
			confirmedThrough: async () => undefined,
		});
		assert.equal(
			(await blocked.purge(partition.topic, journal.status().revision)).through,
			old.seq,
		);
		assert.equal(
			(await jsm.streams.info(receipt.stream)).state.first_seq,
			offline.seq,
		);
		const retention = new NatsRetentionOperator(journal, jsm, topology, {
			confirmedThrough: async ({
				stream,
				consumer,
				firstSequence,
				lastSequence,
			}) => {
				const key = JSON.stringify([
					stream.created,
					consumer.created,
					consumer.operationId,
				]);
				for (let seq = firstSequence; seq <= lastSequence; seq++) {
					if (
						!effects
							.prepare("SELECT 1 FROM jobs WHERE membership=? AND position=?")
							.get(key, String(seq))
					)
						return seq - 1;
				}
				return lastSequence;
			},
		});
		const purged = await retention.purge(
			partition.topic,
			journal.status().revision,
		);
		assert.equal(purged.through, offline.seq);
		assert.equal(
			(await jsm.streams.info(receipt.stream)).state.first_seq,
			sentinel.seq,
		);
		await reopened.provision();
		const info = await jsm.consumers.info(receipt.stream, enrolled.durable);
		assert.equal(info.created, enrolled.created);
		assert.equal(info.ack_floor.stream_seq, offline.seq);
		const other = new NatsTopologyOperator(
			DeploymentJournal.create(join(root, "other-nats"), "jetstream"),
			jsm,
			manifest,
			options,
		);
		await assert.rejects(other.provision(), { reason: "manifest-mismatch" });
		assert.ok(await jsm.consumers.delete(receipt.stream, enrolled.durable));
		await assert.rejects(reopened.provision(), {
			code: JetStreamApiCodes.ConsumerNotFound,
		});
		assert.equal((await jsm.consumers.list(receipt.stream).next()).length, 0);
		return {
			capturedStart: enrolled.startSequence,
			offline: offline.seq,
			ackFloor: info.ack_floor.stream_seq,
			purgedThrough: purged.through,
			unread: sentinel.seq,
			journalRevision: DeploymentJournal.open(path, "jetstream").status()
				.revision,
		};
	} finally {
		await nc.close();
	}
}

async function run() {
	const lab = await LocalBrokerLab.local();
	const root = await mkdtemp(join(tmpdir(), "flume-local-operator-"));
	console.log("Disposable topology qualification", lab.project, root);
	await using cleanup = new AsyncDisposableStack();
	cleanup.defer(() => rm(root, { recursive: true, force: true }));
	cleanup.defer(() =>
		lab
			.compose(
				"-f",
				"qualification/topology-ports.yaml",
				"down",
				"--volumes",
				"--timeout",
				"2",
			)
			.then(() => {}),
	);
	console.log(
		"Redis retention incidents",
		JSON.stringify(await qualifyRedisRetentionIncidents(root)),
	);
	await lab.compose(
		"-f",
		"qualification/topology-ports.yaml",
		"up",
		"-d",
		"--wait",
		"--wait-timeout",
		"45",
	);
	console.log("Redis enrollment", JSON.stringify(await redis(lab, root)));
	console.log("JetStream enrollment", JSON.stringify(await nats(lab, root)));
	console.log(
		"JetStream pressure",
		JSON.stringify(await qualifyJetStreamPressure(lab, root)),
	);
}
void run().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
