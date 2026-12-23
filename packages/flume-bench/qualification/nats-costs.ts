import assert from "node:assert/strict";
import {
	AckPolicy,
	Consumer,
	JetStreamClient,
	JetStreamManager,
	jetstream,
	jetstreamManager,
	StorageType,
} from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { natsAdmin } from "../benchmark/bench-endpoints";
import { bySize } from "./by-size";
import { eventually } from "./eventually";
import { awaitedMicros, Spread } from "./timing";

const PUBLISHED = { name: "COSTS", subject: "costs.rtt" };
const PULLED = { name: "COSTS_PULL", subject: "costs.pull" };
const PULLS = { warmup: 500, count: 1000 };
const WAITING = 3500;
const UNINTERRUPTED = new AbortController().signal;

export async function natsCosts() {
	const connection = await connect({ ...natsAdmin, timeout: 2000 });

	try {
		const manager = await eventually(
			() => jetstreamManager(connection, { timeout: 2000 }),
			UNINTERRUPTED,
		);
		const client = jetstream(connection);

		for (const stream of [PUBLISHED, PULLED])
			await eventually(() => addStream(manager, stream), UNINTERRUPTED);

		return {
			version: connection.info?.version,
			publish: await bySize((size) => publishCost(client, manager, size)),
			fetchOneWaiting: await fetchCost(client, () =>
				eventually(() => addPuller(manager), UNINTERRUPTED),
			),
		};
	} finally {
		await connection.close();
	}
}

async function addStream(
	manager: JetStreamManager,
	{ name, subject }: typeof PUBLISHED,
): Promise<void> {
	await manager.streams.add({
		name,
		subjects: [subject],
		num_replicas: 3,
		storage: StorageType.File,
	});
}

async function addPuller(manager: JetStreamManager): Promise<void> {
	await manager.consumers.add(PULLED.name, {
		durable_name: "puller",
		ack_policy: AckPolicy.Explicit,
		num_replicas: 3,
	});
}

async function publishCost(
	client: JetStreamClient,
	manager: JetStreamManager,
	size: number,
): Promise<Spread> {
	const body = Buffer.alloc(size, 120);
	const cost = await awaitedMicros({ warmup: 200, count: 1000 }, () =>
		client.publish(PUBLISHED.subject, body),
	);

	await manager.streams.purge(PUBLISHED.name);

	return cost;
}

async function fetchCost(
	client: JetStreamClient,
	addConsumer: () => Promise<void>,
): Promise<Spread> {
	const body = Buffer.alloc(1024, 120);

	for (let message = 0; message < WAITING; message += 1)
		await client.publish(PULLED.subject, body);

	await addConsumer();

	const consumer = await client.consumers.get(PULLED.name, "puller");

	return awaitedMicros(PULLS, () => fetchOne(consumer));
}

async function fetchOne(consumer: Consumer): Promise<void> {
	const messages = await consumer.fetch({ max_messages: 1, expires: 2000 });
	let received = 0;

	for await (const message of messages) {
		message.ack();
		received += 1;
	}

	assert.equal(received, 1, "a waiting message per pull");
}
