import assert from "node:assert/strict";
import { join } from "node:path";
import { Envelope, EventId, TopologyManifest } from "@joaofnds/flume";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import {
	addressFor,
	NatsStreamsBroker,
	NatsTopology,
} from "@joaofnds/flume-nats";
import { NatsTopologyOperator } from "@joaofnds/flume-nats/operator";
import { JetStreamApiError, StorageType } from "@nats-io/jetstream";
import { eventually } from "./local-broker-lab";
import type { NatsOperator } from "./nats-operator";

const MiB = 1024 ** 2;
const accountLimit = 3 * 64 * MiB;
const excess = { name: "LAB_EXCESS", bytes: 16 * MiB };
const manifest = new TopologyManifest({
	generation: "local-quota",
	topics: ["north", "south"].map((name) => ({
		name,
		subscriptions: [{ name: "worker" }],
	})),
});
const options = { liveBytes: 24 * MiB, parkingBytes: 4 * MiB };

function quotaRefusal(error: unknown) {
	assert.ok(error instanceof JetStreamApiError, String(error));
	assert.equal(error.code, 10047);
	assert.equal(error.message, "insufficient storage resources available");

	return `${error.code} ${error.message}`;
}

function placementRefusal(error: unknown) {
	assert.ok(error instanceof JetStreamApiError, String(error));
	assert.equal(error.code, 10005);
	assert.equal(
		error.message,
		"no suitable peers for placement, insufficient storage",
	);
}

export async function qualifyJetStreamQuota(
	{ credentials, jsm }: NatsOperator,
	root: string,
) {
	const { limits } = await jsm.getAccountInfo();
	assert.equal(limits.max_storage, accountLimit);
	await jsm.streams.add({
		name: excess.name,
		subjects: ["lab.excess"],
		storage: StorageType.File,
		num_replicas: 3,
		max_bytes: excess.bytes,
	});

	const journal = DeploymentJournal.create(
		join(root, "jetstream-quota"),
		"jetstream-quota",
	);
	const operator = new NatsTopologyOperator(journal, jsm, manifest, options);

	let refusal = "";
	await assert.rejects(operator.provision(), (error) => {
		refusal = quotaRefusal(error);
		return true;
	});
	const pending = journal.status().pending;
	assert.ok(pending);

	const [north, south] = manifest.topics.map(({ topic }) => topic);
	const kept = addressFor(north, manifest.generation).stream.name;
	await eventually(async () => {
		const { cluster } = await jsm.streams.info(kept);
		assert.ok(cluster?.leader);
		assert.equal(cluster?.replicas?.filter((r) => r.current).length, 2);
	});

	await assert.rejects(operator.provision(), (error) => {
		quotaRefusal(error);
		return true;
	});
	assert.equal(journal.status().pending?.operationId, pending.operationId);

	await jsm.streams.delete(excess.name);
	const freed = performance.now();
	let placementRefusals = 0;
	const registration = await eventually(async () => {
		try {
			return await operator.provision();
		} catch (error) {
			placementRefusal(error);
			placementRefusals++;
			throw error;
		}
	});
	const resumeMs = Math.round(performance.now() - freed);
	assert.equal(journal.status().pending, undefined);

	const topology = new NatsTopology(manifest, registration, options);
	const broker = new NatsStreamsBroker({ topology, nats: credentials });
	await broker.connect();
	try {
		await broker.publish(
			south,
			new Envelope({
				id: new EventId({ producer: "quota", value: "1" }),
				payload: Buffer.from("after the excess was removed"),
				dispatchedAt: new Date(),
			}).toBytes(),
		);
	} finally {
		await broker.close();
	}
	const southStream = addressFor(south, manifest.generation).stream.name;
	const published = (await jsm.streams.info(southStream)).state;
	assert.equal(published.messages, 1);
	await topology.inspectConsumer(jsm, manifest.topics[1].subscriptions[0]);

	return {
		accountLimit,
		excessBytes: excess.bytes,
		refusal,
		pending: pending.kind,
		placementRefusals,
		resumeMs,
		resumedStreams: registration.streams.length,
		publishedAfterResume: published.last_seq,
	};
}
