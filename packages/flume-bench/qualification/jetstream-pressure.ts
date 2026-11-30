import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	Envelope,
	EventId,
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	PublishOutcomeError,
	RetryPolicy,
	Subscription,
	Topic,
	TopologyManifest,
} from "@joaofnds/flume";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import {
	addressFor,
	NatsStreamsBroker,
	NatsTopology,
} from "@joaofnds/flume-nats";
import {
	NatsRetentionOperator,
	NatsTopologyOperator,
} from "@joaofnds/flume-nats/operator";
import { JetStreamApiError, jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { eventually, type LocalBrokerLab } from "./local-broker-lab";

const topic = new Topic("intake");
const manifest = new TopologyManifest({
	generation: "local-pressure",
	topics: [{ name: topic.name, subscriptions: [{ name: "worker" }] }],
});
const member = manifest.topics[0].subscriptions[0];
const options = {
	liveBytes: 2 * (MAX_LIVE_FRAME_BYTES + 1024),
	parkingBytes: 2 * (MAX_PARKING_FRAME_BYTES + 1024),
};
const payloadBytes = 4096;

function eventId(n: number) {
	return new EventId({ producer: "intake", value: String(n) });
}

function frame(n: number) {
	return new Envelope({
		id: eventId(n),
		payload: Buffer.alloc(payloadBytes, n % 256),
		dispatchedAt: new Date(),
	}).toBytes();
}

function capacityRefusal(error: unknown) {
	assert.ok(error instanceof PublishOutcomeError, String(error));
	assert.equal(error.outcome, "rejected");
	assert.ok(error.cause instanceof JetStreamApiError, String(error.cause));
	assert.equal(error.cause.code, 10077);
	assert.equal(error.cause.message, "maximum bytes exceeded");
	return `${error.cause.code} ${error.cause.message}`;
}

export async function qualifyJetStreamPressure(
	lab: LocalBrokerLab,
	root: string,
) {
	const servers = await Promise.all(
		["nats-a", "nats-b", "nats-c"].map((node) =>
			lab.compose("port", node, "4222"),
		),
	);
	const credentials = { servers, user: "operator", pass: lab.password };
	await using cleanup = new AsyncDisposableStack();
	const nc = await connect({
		...credentials,
		ignoreClusterUpdates: true,
		timeout: 2000,
	});
	cleanup.defer(() => nc.close());
	const jsm = await eventually(() => jetstreamManager(nc, { timeout: 2000 }));
	const journal = DeploymentJournal.create(
		join(root, "jetstream-pressure"),
		"jetstream-pressure",
	);
	const registration = await eventually(() =>
		new NatsTopologyOperator(journal, jsm, manifest, options).provision(),
	);
	const topology = new NatsTopology(manifest, registration, options);
	const stream = addressFor(topic, manifest.generation).stream.name;
	const state = async () => (await jsm.streams.info(stream)).state;
	const configured = await jsm.streams.info(stream);
	assert.equal(configured.config.discard, "new");
	const limit = configured.config.max_bytes;
	assert.ok(limit > 0 && limit < options.liveBytes);
	assert.equal(configured.config.num_replicas, 3);
	await eventually(async () => {
		const { cluster } = await jsm.streams.info(stream);
		assert.equal(cluster?.replicas?.filter((r) => r.current).length, 2);
	});

	const db = new DatabaseSync(join(root, "jetstream-pressure.sqlite"));
	cleanup.defer(() => db.close());
	db.exec(
		"CREATE TABLE effects (membership TEXT, position INTEGER, event TEXT NOT NULL, PRIMARY KEY(membership,position)) STRICT",
	);
	const receipt = topology.consumerReceipt(member);
	const membershipOf = (consumer: typeof receipt) =>
		JSON.stringify([consumer.created, consumer.operationId]);
	const insert = db.prepare(
		"INSERT INTO effects VALUES (?,?,?) ON CONFLICT DO NOTHING",
	);
	const effect = db.prepare(
		"SELECT 1 FROM effects WHERE membership=? AND position=?",
	);
	const recorded = db.prepare(
		"SELECT position, event FROM effects ORDER BY position",
	);
	const recordedEvents = () =>
		recorded.all().map((row) => [row.position, row.event]);
	const eventsAt = (published: readonly number[]) =>
		published.map((n, index) => [index + 1, eventId(n).key()]);

	const broker = new NatsStreamsBroker({ topology, nats: credentials });
	cleanup.defer(() => broker.close());
	await broker.connect();
	const gate = Promise.withResolvers<void>();
	const running = await broker.consume(
		new Subscription({
			...member,
			retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
			handler: { async handle() {} },
		}),
		async (msg) => {
			await gate.promise;
			insert.run(
				membershipOf(receipt),
				Number(msg.id),
				Envelope.parse(msg.body).id.key(),
			);
			await msg.ack();
		},
	);
	cleanup.defer(() => running.stop());
	cleanup.defer(() => gate.resolve());

	const confirmed: number[] = [];
	let refusal = "";
	for (let n = 1; !refusal; n++) {
		assert.ok(n <= 64, "the live stream never refused a publish");
		await broker.publish(topic, frame(n)).then(
			() => confirmed.push(n),
			(error: unknown) => {
				refusal = capacityRefusal(error);
			},
		);
	}
	const full = await state();
	assert.equal(full.messages, confirmed.length);
	assert.equal(full.last_seq, confirmed.length);
	assert.ok(full.bytes <= limit);
	for (let seq = 1; seq <= full.last_seq; seq++) {
		const stored = await jsm.streams.getMessage(stream, { seq });
		assert.ok(stored);
		assert.equal(
			Envelope.parse(stored.data).id.value,
			String(confirmed[seq - 1]),
		);
	}

	gate.resolve();
	await eventually(async () => {
		const info = await topology.inspectConsumer(jsm, member);
		assert.equal(info.ack_floor.stream_seq, full.last_seq);
		assert.equal(info.num_ack_pending, 0);
	});
	assert.deepEqual(recordedEvents(), eventsAt(confirmed));
	const rejected = confirmed.length + 1;
	await assert.rejects(broker.publish(topic, frame(rejected)), (error) => {
		capacityRefusal(error);
		return true;
	});
	const settled = await state();
	assert.equal(settled.messages, full.messages);
	assert.equal(settled.last_seq, full.last_seq);

	const retention = new NatsRetentionOperator(journal, jsm, topology, {
		async confirmedThrough({ consumer, firstSequence, lastSequence }) {
			const membership = membershipOf(consumer);
			for (let seq = firstSequence; seq <= lastSequence; seq++)
				if (!effect.get(membership, seq)) return seq - 1;
			return lastSequence;
		},
	});
	const purgeStartedAt = performance.now();
	const purged = await retention.purge(topic, journal.status().revision);
	assert.equal(purged.through, full.last_seq);
	const drained = await state();
	assert.equal(drained.messages, 0);
	assert.equal(drained.first_seq, full.last_seq + 1);

	await broker.publish(topic, frame(rejected));
	const recoveryMs = Math.round(performance.now() - purgeStartedAt);
	const resumed = await state();
	assert.equal(resumed.messages, 1);
	assert.equal(resumed.last_seq, full.last_seq + 1);
	await eventually(async () => {
		assert.ok(effect.get(membershipOf(receipt), resumed.last_seq));
	});
	assert.deepEqual(recordedEvents(), eventsAt([...confirmed, rejected]));
	return {
		liveBytes: options.liveBytes,
		limit,
		payloadBytes,
		confirmed: confirmed.length,
		storedBytes: full.bytes,
		refusal,
		refusedAfterSettlement: rejected,
		purgedThrough: purged.through,
		resumedSequence: resumed.last_seq,
		recoveryMs,
	};
}
