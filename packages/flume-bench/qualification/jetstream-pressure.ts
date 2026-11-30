import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	DeadLetter,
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
import { JetStreamApiError } from "@nats-io/jetstream";
import { eventually } from "./local-broker-lab";
import {
	effectEvidence,
	membershipOf,
	type NatsOperator,
} from "./nats-operator";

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
const concurrentPublishes = 4;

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

async function fillUntilRefused(broker: NatsStreamsBroker) {
	const confirmed: number[] = [];
	for (let first = 1; first <= 64; first += concurrentPublishes) {
		const batch = Array.from(
			{ length: concurrentPublishes },
			(_, offset) => first + offset,
		);
		const outcomes = await Promise.allSettled(
			batch.map((n) => broker.publish(topic, frame(n))),
		);
		const refused = batch.filter((_, i) => outcomes[i].status === "rejected");
		const refusals = outcomes.flatMap((outcome) =>
			outcome.status === "rejected" ? [capacityRefusal(outcome.reason)] : [],
		);
		confirmed.push(
			...batch.filter((_, i) => outcomes[i].status === "fulfilled"),
		);
		if (refused.length > 0) return { confirmed, refused, refusal: refusals[0] };
	}

	assert.fail("the live stream never refused a publish");
}

function effectStore(path: string) {
	const db = new DatabaseSync(path);
	db.exec(
		"CREATE TABLE effects (membership TEXT, position INTEGER, event TEXT NOT NULL, outcome TEXT NOT NULL, PRIMARY KEY(membership,position)) STRICT",
	);
	const insert = db.prepare(
		"INSERT INTO effects VALUES (?,?,?,?) ON CONFLICT DO NOTHING",
	);
	const effect = db.prepare(
		"SELECT 1 FROM effects WHERE membership=? AND position=?",
	);
	const recorded = db.prepare(
		"SELECT position, event, outcome FROM effects ORDER BY position",
	);

	return {
		record: (
			membership: string,
			position: number,
			event: string,
			outcome: "effect" | "parked",
		) => insert.run(membership, position, event, outcome),
		settled: (membership: string, position: number) =>
			Boolean(effect.get(membership, position)),
		events: () =>
			recorded.all().map((row) => [row.position, row.event, row.outcome]),
		[Symbol.dispose]: () => db.close(),
	};
}

function settledAt(stored: readonly number[]) {
	return stored.map((n, index) => [
		index + 1,
		eventId(n).key(),
		index === 0 ? "parked" : "effect",
	]);
}

export async function qualifyJetStreamPressure(
	{ credentials, jsm }: NatsOperator,
	root: string,
) {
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

	await using cleanup = new AsyncDisposableStack();
	const effects = cleanup.use(
		effectStore(join(root, "jetstream-pressure.sqlite")),
	);
	const membership = membershipOf(topology.consumerReceipt(member));
	const subscription = new Subscription({
		...member,
		retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
		handler: { async handle() {} },
	});
	const parking = subscription.parkingTopic();
	const broker = new NatsStreamsBroker({ topology, nats: credentials });
	cleanup.defer(() => broker.close());
	await broker.connect();
	const gate = Promise.withResolvers<void>();
	const running = await broker.consume(subscription, async (msg) => {
		await gate.promise;
		const position = Number(msg.id);
		const event = Envelope.parse(msg.body).id.key();
		if (position === 1) {
			await msg.park(
				parking,
				new DeadLetter({
					body: msg.body,
					details: {
						source: { cause: "permanent-failure", eventId: event },
						destination: parking.key(),
						deliveryCount: msg.deliveryCount,
						parkedAt: new Date(),
						handlerInvoked: true,
					},
				}).toBytes(),
			);
		}
		effects.record(
			membership,
			position,
			event,
			position === 1 ? "parked" : "effect",
		);
		await msg.ack();
	});
	cleanup.defer(() => running.stop());
	cleanup.defer(() => gate.resolve());

	const { confirmed, refused, refusal } = await fillUntilRefused(broker);
	const full = await state();
	assert.equal(full.messages, confirmed.length);
	assert.equal(full.last_seq, confirmed.length);
	assert.ok(full.bytes <= limit);
	const stored: number[] = [];
	for (let seq = 1; seq <= full.last_seq; seq++) {
		const message = await jsm.streams.getMessage(stream, { seq });
		assert.ok(message);
		stored.push(Number(Envelope.parse(message.data).id.value));
	}
	assert.deepEqual(
		stored.toSorted((a, b) => a - b),
		confirmed.toSorted((a, b) => a - b),
	);

	gate.resolve();
	await eventually(async () => {
		const info = await topology.inspectConsumer(jsm, member);
		assert.equal(info.ack_floor.stream_seq, full.last_seq);
		assert.equal(info.num_ack_pending, 0);
	});
	assert.deepEqual(effects.events(), settledAt(stored));
	const parkingStream = addressFor(parking, manifest.generation).stream.name;
	assert.equal((await jsm.streams.info(parkingStream)).state.messages, 1);
	const parked = await jsm.streams.getMessage(parkingStream, { seq: 1 });
	assert.ok(parked);
	assert.deepEqual(DeadLetter.parse(parked.data).details.source, {
		cause: "permanent-failure",
		eventId: eventId(stored[0]).key(),
	});

	const rejected = refused[0];
	await assert.rejects(broker.publish(topic, frame(rejected)), (error) => {
		capacityRefusal(error);
		return true;
	});
	const settled = await state();
	assert.equal(settled.messages, full.messages);
	assert.equal(settled.last_seq, full.last_seq);

	const retention = new NatsRetentionOperator(
		journal,
		jsm,
		topology,
		effectEvidence(effects.settled),
	);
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
		assert.ok(effects.settled(membership, resumed.last_seq));
	});
	assert.deepEqual(effects.events(), settledAt([...stored, rejected]));

	return {
		liveBytes: options.liveBytes,
		limit,
		payloadBytes,
		concurrentPublishes,
		confirmed: confirmed.length,
		refusedInFinalBatch: refused.length,
		storedBytes: full.bytes,
		refusal,
		parked: eventId(stored[0]).key(),
		refusedAfterSettlement: rejected,
		purgedThrough: purged.through,
		resumedSequence: resumed.last_seq,
		recoveryMs,
	};
}
