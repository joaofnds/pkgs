import assert from "node:assert/strict";
import { test } from "node:test";
import { Topic } from "@joaofnds/flume";
import { BenchBatch } from "./bench-batch";
import { timedBatch } from "./bench-systems";

test("duplicate and late confirmations cannot stand in for an original submission", async () => {
	const processed: string[] = [];
	const deliver = (batch: BenchBatch, payload: string) =>
		batch.deliver({
			topic: new Topic("test"),
			id: "broker-local-id",
			deliveryCount: 1,
			body: Buffer.from(JSON.stringify(payload)),
			async park() {
				assert.fail("unexpected parking");
			},
			async ack() {
				processed.push(payload);
			},
			async nack() {
				assert.fail("unexpected nack");
			},
		});

	const warmup = new BenchBatch(1, false);
	const previous = warmup.submit(64);
	await warmup.run(1, async () => {
		await deliver(warmup, previous);
	});

	const sample = new BenchBatch(2, true);
	const submitted: string[] = [];
	const published = Promise.withResolvers<void>();
	let finished = false;
	const complete = sample
		.run(2, async (count) => {
			for (let i = 0; i < count; i++) submitted.push(sample.submit(64));
			published.resolve();
		})
		.then(() => {
			finished = true;
		});
	await published.promise;
	const [a, b] = submitted;
	assert.equal(new Set([previous, a, b]).size, 3);
	for (const payload of submitted)
		assert.equal(Buffer.byteLength(JSON.stringify(payload)), 64);

	await deliver(sample, a);
	await deliver(sample, previous);
	// A repeated completion event from BullMQ uses the processor's job data.
	sample.received(a);
	sample.confirm(a);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(finished, false);
	assert.equal(sample.latencies.length, 1);

	sample.received(b);
	sample.confirm(b);
	await complete;
	assert.equal(sample.latencies.length, 2);
	assert.deepEqual(processed, [previous, a, previous]);
});

test("the throughput sample excludes pruning even when it dominates wall time", async () => {
	let clockMs = 0;
	const durationNs = await timedBatch(
		{
			async runBatch() {
				clockMs += 7;
			},
			async prune() {
				clockMs += 300;
			},
		},
		() => clockMs,
	);
	assert.equal(durationNs, 7_000_000);
	assert.equal(clockMs, 307);
});
