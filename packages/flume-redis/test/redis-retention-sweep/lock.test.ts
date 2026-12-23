import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SHORTEST_PERIOD_SHARE, SystemClock } from "@joaofnds/flume";
import { sweepLockKey } from "../../src/redis-keys";
import { RedisRetentionSweep } from "../../src/redis-retention-sweep";
import { chargeOf } from "../support/charge-of";
import { SWEEP_INSTANCE_ID, SweepHarness } from "../support/sweep-harness";
import { PERIOD_MS } from "../support/sweep-runs";
import { uniqueTopic } from "../support/unique-topic";

const systemClock = new SystemClock();
const NEXT_SWEEP_DUE_MS = SHORTEST_PERIOD_SHARE * PERIOD_MS;

describe(RedisRetentionSweep, () => {
	let harness: SweepHarness;

	beforeAll(async () => {
		harness = await SweepHarness.setup();
	});

	afterAll(() => harness.teardown());

	it("holds the topic's sweep lock under the instance's id until its next sweep may be due", async () => {
		const topic = uniqueTopic();
		await harness.topics.store(topic);

		const startedAtMs = systemClock.monotonicNow();
		await harness.sweeps.run(topic);
		const lock = sweepLockKey(topic);
		const leftMs = await harness.server.client.pTTL(lock);
		const elapsedMs = systemClock.monotonicNow() - startedAtMs;

		expect(await harness.server.client.get(lock)).toBe(SWEEP_INSTANCE_ID);
		expect(leftMs).toBeLessThanOrEqual(NEXT_SWEEP_DUE_MS);
		expect(leftMs + elapsedMs).toBeGreaterThanOrEqual(NEXT_SWEEP_DUE_MS - 1);
	});

	describe("when another instance holds the topic's sweep lock", () => {
		it("removes and counts nothing", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.store(topic);
			await harness.topics.subscribe(chargeOf(topic));
			await harness.server.client.set(sweepLockKey(topic), "another", {
				expiration: { type: "PX", value: PERIOD_MS },
			});

			const counted = await harness.sweeps.reported(topic);

			expect({
				remaining: await harness.topics.ids(topic),
				counted,
				totals: await harness.sweeps.totalsOf(chargeOf(topic)),
			}).toEqual({ remaining: ids, counted: [], totals: undefined });
		});
	});

	describe("when its period has passed before it starts", () => {
		it("removes nothing", async () => {
			const topic = uniqueTopic();
			const ids = await harness.topics.store(topic);
			const ended = new AbortController();
			ended.abort();

			await harness.sweeps.run(topic, { signal: ended.signal });

			expect(await harness.topics.ids(topic)).toEqual(ids);
		});
	});
});
