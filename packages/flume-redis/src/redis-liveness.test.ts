import { beforeEach, describe, expect, it } from "bun:test";
import { SystemClock } from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import { elapsed } from "@joaofnds/flume-test-support";
import { PING_INTERVAL_MS, RedisLiveness } from "./redis-liveness";
import { FakeRedisClient } from "./test-support/fake-redis-client";

const systemClock = new SystemClock();
const ANSWER_WITHIN_MS = 10_000;

describe(RedisLiveness, () => {
	let clock: FakeClock;
	let client: FakeRedisClient;
	let liveness: RedisLiveness;
	let unanswered: number;

	beforeEach(async () => {
		clock = new FakeClock();
		client = new FakeRedisClient();
		unanswered = 0;
		liveness = new RedisLiveness({
			connection: client,
			clock,
			answerWithinMs: ANSWER_WITHIN_MS,
			unanswered: () => {
				unanswered += 1;
			},
		});
		await client.connect();
		liveness.start();
	});

	async function pass(ms: number): Promise<void> {
		clock.advance(ms);
		await elapsed(0, systemClock);
	}

	it("pings once a period while the server answers", async () => {
		for (let period = 0; period < 10; period += 1) await pass(PING_INTERVAL_MS);

		expect({ pings: client.pings, unanswered }).toEqual({
			pings: 10,
			unanswered: 0,
		});
	});

	it("tells of a ping unanswered past its limit", async () => {
		client.fallSilent();
		await pass(PING_INTERVAL_MS);

		await pass(ANSWER_WITHIN_MS);

		expect(unanswered).toBe(1);
	});

	it("takes an answer in the last millisecond of the limit", async () => {
		client.fallSilent();
		await pass(PING_INTERVAL_MS);
		await pass(ANSWER_WITHIN_MS - 1);
		client.answerAgain();
		await pass(0);

		await pass(1);

		expect(unanswered).toBe(0);
	});

	it("counts a refused ping as an answer", async () => {
		client.refusePings();
		await pass(PING_INTERVAL_MS);

		await pass(ANSWER_WITHIN_MS);

		expect(unanswered).toBe(0);
	});

	it("counts no answer in a ping that fails with its connection", async () => {
		client.fallSilent();
		await pass(PING_INTERVAL_MS);
		client.destroy();
		await pass(0);

		await pass(ANSWER_WITHIN_MS);

		expect(unanswered).toBe(1);
	});

	describe("stop", () => {
		it("leaves no timer running between pings", () => {
			liveness.stop();

			expect(clock.pendingTimers).toBe(0);
		});

		it("leaves no timer running while a ping waits", async () => {
			client.fallSilent();
			await pass(PING_INTERVAL_MS);

			liveness.stop();

			expect(clock.pendingTimers).toBe(0);
		});

		it("leaves no timer running once a ping in flight is answered", async () => {
			client.fallSilent();
			await pass(PING_INTERVAL_MS);
			liveness.stop();

			client.answerAgain();
			await pass(0);

			expect(clock.pendingTimers).toBe(0);
		});
	});

	describe("when it starts again before the next ping", () => {
		it("still pings once a period", async () => {
			await pass(PING_INTERVAL_MS - 1);
			liveness.stop();
			liveness.start();

			await pass(PING_INTERVAL_MS);

			expect(client.pings).toBe(1);
		});
	});
});
