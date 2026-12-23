import { beforeEach, describe, expect, it } from "bun:test";
import { SystemClock } from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import { elapsed } from "@joaofnds/flume-test-support";
import { ReadOnlyServerError } from "./read-only-server-error";
import { CHECK_INTERVAL_MS, RedisLiveness } from "./redis-liveness";
import { ServerUnresponsiveError } from "./server-unresponsive-error";
import { FakeRedisClient } from "./test-support/fake-redis-client";

const systemClock = new SystemClock();
const ANSWER_WITHIN_MS = 10_000;

describe(RedisLiveness, () => {
	let clock: FakeClock;
	let client: FakeRedisClient;
	let liveness: RedisLiveness;
	let failures: Error[];

	beforeEach(async () => {
		clock = new FakeClock();
		client = new FakeRedisClient();
		failures = [];
		liveness = new RedisLiveness({
			connection: client,
			clock,
			answerWithinMs: ANSWER_WITHIN_MS,
			failed: (failure) => failures.push(failure),
		});
		await client.connect();
		liveness.start();
	});

	async function pass(ms: number): Promise<void> {
		clock.advance(ms);
		await elapsed(0, systemClock);
	}

	it("asks once a period while the server answers", async () => {
		for (let period = 0; period < 10; period += 1)
			await pass(CHECK_INTERVAL_MS);

		expect([client.checks, failures]).toEqual([10, []]);
	});

	it("tells of a check unanswered past its limit", async () => {
		client.fallSilent();
		await pass(CHECK_INTERVAL_MS);

		await pass(ANSWER_WITHIN_MS);

		expect(failures).toEqual([new ServerUnresponsiveError(ANSWER_WITHIN_MS)]);
	});

	it("takes an answer in the last millisecond of the limit", async () => {
		client.fallSilent();
		await pass(CHECK_INTERVAL_MS);
		await pass(ANSWER_WITHIN_MS - 1);
		client.answerAgain();
		await pass(0);

		await pass(1);

		expect(failures).toEqual([]);
	});

	it("counts an error reply as an answer", async () => {
		client.refuseCommands();
		await pass(CHECK_INTERVAL_MS);

		await pass(ANSWER_WITHIN_MS);

		expect(failures).toEqual([]);
	});

	it("tells of a server that became a read-only replica", async () => {
		client.demote();

		await pass(CHECK_INTERVAL_MS);

		expect([failures, clock.pendingTimers]).toEqual([
			[new ReadOnlyServerError()],
			0,
		]);
	});

	it("goes on with a server that became a replica open to writes", async () => {
		client.demote({ writable: true });

		await pass(CHECK_INTERVAL_MS);
		await pass(CHECK_INTERVAL_MS);

		expect([client.checks, failures]).toEqual([2, []]);
	});

	it("counts no answer in a check that fails with its connection", async () => {
		client.fallSilent();
		await pass(CHECK_INTERVAL_MS);
		client.destroy();
		await pass(0);

		await pass(ANSWER_WITHIN_MS);

		expect(failures).toEqual([new ServerUnresponsiveError(ANSWER_WITHIN_MS)]);
	});

	describe("stop", () => {
		it("leaves no timer running between checks", () => {
			liveness.stop();

			expect(clock.pendingTimers).toBe(0);
		});

		it("leaves no timer running while a check waits", async () => {
			client.fallSilent();
			await pass(CHECK_INTERVAL_MS);

			liveness.stop();

			expect(clock.pendingTimers).toBe(0);
		});

		it("says nothing of a check in flight", async () => {
			client.fallSilent();
			await pass(CHECK_INTERVAL_MS);
			client.demote();
			liveness.stop();

			client.answerAgain();
			await pass(0);

			expect(failures).toEqual([]);
		});

		it("leaves no timer running once a check in flight is answered", async () => {
			client.fallSilent();
			await pass(CHECK_INTERVAL_MS);
			liveness.stop();

			client.answerAgain();
			await pass(0);

			expect(clock.pendingTimers).toBe(0);
		});
	});

	describe("when it starts again before the next check", () => {
		it("still asks once a period", async () => {
			await pass(CHECK_INTERVAL_MS - 1);
			liveness.stop();
			liveness.start();

			await pass(CHECK_INTERVAL_MS);

			expect(client.checks).toBe(1);
		});
	});
});
