import { expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { TopologyManifest } from "@joaofnds/flume";
import { DeploymentJournal } from "@joaofnds/flume/operator";
import { addressFor } from "../src/nats-address";
import { NatsRetentionOperator } from "../src/nats-retention-operator";
import { NatsTopology } from "../src/nats-topology";
import { NatsTopologyOperator } from "../src/nats-topology-operator";
import { NatsHarness } from "./support/nats-harness";

it("keeps a JetStream purge independent from a late settlement read and checks fresh evidence on recovery", async () => {
	await using harness = await NatsHarness.start();
	const dir = await mkdtemp(join(tmpdir(), "flume-nats-evidence-")),
		path = join(dir, "journal");
	const held = Promise.withResolvers<number>();
	try {
		const journal = DeploymentJournal.create(path, "nats"),
			manifest = new TopologyManifest({
				generation: crypto.randomUUID(),
				topics: [
					{
						name: "jobs",
						subscriptions: [{ name: "worker", startFrom: "beginning" }],
					},
				],
			});
		const options = {
			profile: "single-node-test" as const,
			liveBytes: 1024 * 1024,
			parkingBytes: 1024 * 1024,
		};
		const registration = await new NatsTopologyOperator(
			journal,
			harness.jsm,
			manifest,
			options,
		).provision();
		const topology = new NatsTopology(manifest, registration, options);
		const { topic, subscriptions } = manifest.topics[0],
			{ subject } = addressFor(topic, manifest.generation),
			{ stream, durable } = topology.consumerReceipt(subscriptions[0]);
		await harness.js.publish(subject, "done");
		const consumer = await harness.js.consumers.get(stream.stream, durable);
		const msg = await consumer.next({ expires: 1000 });
		expect(await msg?.ackAck()).toBe(true);
		await harness.js.publish(subject, "unread");
		let calls = 0,
			signal: AbortSignal | undefined;
		const evidence = {
			timeoutMs: 250,
			confirmedThrough: async (_range: unknown, stop: AbortSignal) => {
				calls++;
				if (calls !== 2) return 1;
				signal = stop;
				return held.promise;
			},
		};
		const revision = journal.status().revision;
		const retention = new NatsRetentionOperator(
			journal,
			harness.jsm,
			topology,
			evidence,
		);
		await expect(retention.purge(topic, revision)).rejects.toMatchObject({
			reason: "timeout",
		});
		expect(signal?.aborted).toBe(true);
		expect(journal.status().pending?.kind).toBe("nats.purge");
		expect(
			(await harness.jsm.streams.info(stream.stream)).state.first_seq,
		).toBe(1);
		const next = new NatsRetentionOperator(
			DeploymentJournal.open(path, "nats"),
			harness.jsm,
			topology,
			evidence,
		);
		await expect(next.purge(topic, revision)).rejects.toMatchObject({
			reason: "busy",
		});
		expect(calls).toBe(2);
		held.resolve(1);
		await setImmediate();
		expect(
			(await harness.jsm.streams.info(stream.stream)).state.first_seq,
		).toBe(1);
		expect(await next.purge(topic, revision)).toEqual({ through: 1 });
		expect((await harness.jsm.streams.info(stream.stream)).state).toMatchObject(
			{ first_seq: 2, messages: 1 },
		);
		expect(calls).toBe(3);
	} finally {
		held.resolve(1);
		await setImmediate();
		await rm(dir, { recursive: true });
	}
});
