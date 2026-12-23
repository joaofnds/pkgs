import { beforeEach, describe, expect, it } from "bun:test";
import { FakeClock } from "@joaofnds/flume/testing";
import { ReadOnlyServerError } from "./read-only-server-error";
import { CHECK_INTERVAL_MS, RedisLiveness } from "./redis-liveness";
import { ServerUnresponsiveError } from "./server-unresponsive-error";
import { FakeRedisClient } from "./test-support/fake-redis-client";
import { passOn } from "./test-support/pass-on";
import { passPeriods } from "./test-support/pass-periods";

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

	it("asks once a period while the server answers", async () => {
		await passPeriods(clock, 10);

		expect([client.checks, failures]).toEqual([10, []]);
	});

	it("tells of a check unanswered past its limit", async () => {
		client.fallSilent();
		await passOn(clock, CHECK_INTERVAL_MS);

		await passOn(clock, ANSWER_WITHIN_MS);

		expect(failures).toEqual([new ServerUnresponsiveError(ANSWER_WITHIN_MS)]);
	});

	it("takes an answer in the last millisecond of the limit", async () => {
		client.fallSilent();
		await passOn(clock, CHECK_INTERVAL_MS);
		await passOn(clock, ANSWER_WITHIN_MS - 1);
		client.answerAgain();
		await passOn(clock, 0);

		await passOn(clock, 1);

		expect(failures).toEqual([]);
	});

	it("counts an error reply as an answer", async () => {
		client.refuseCommands();
		await passOn(clock, CHECK_INTERVAL_MS);

		await passOn(clock, ANSWER_WITHIN_MS);

		expect(failures).toEqual([]);
	});

	it("tells of a server that became a read-only replica", async () => {
		client.demote();

		await passOn(clock, CHECK_INTERVAL_MS);

		expect([failures, clock.pendingTimers]).toEqual([
			[new ReadOnlyServerError()],
			0,
		]);
	});

	it("goes on with a server that became a replica open to writes", async () => {
		client.demote({ writable: true });

		await passOn(clock, CHECK_INTERVAL_MS);
		await passOn(clock, CHECK_INTERVAL_MS);

		expect([client.checks, failures]).toEqual([2, []]);
	});

	it("counts no answer in a check that fails with its connection", async () => {
		client.fallSilent();
		await passOn(clock, CHECK_INTERVAL_MS);
		client.destroy();
		await passOn(clock, 0);

		await passOn(clock, ANSWER_WITHIN_MS);

		expect(failures).toEqual([new ServerUnresponsiveError(ANSWER_WITHIN_MS)]);
	});

	describe("stop", () => {
		it("leaves no timer running between checks", () => {
			liveness.stop();

			expect(clock.pendingTimers).toBe(0);
		});

		it("leaves no timer running while a check waits", async () => {
			client.fallSilent();
			await passOn(clock, CHECK_INTERVAL_MS);

			liveness.stop();

			expect(clock.pendingTimers).toBe(0);
		});

		it("says nothing of a check in flight", async () => {
			client.fallSilent();
			await passOn(clock, CHECK_INTERVAL_MS);
			client.demote();
			liveness.stop();

			client.answerAgain();
			await passOn(clock, 0);

			expect(failures).toEqual([]);
		});

		it("leaves no timer running once a check in flight is answered", async () => {
			client.fallSilent();
			await passOn(clock, CHECK_INTERVAL_MS);
			liveness.stop();

			client.answerAgain();
			await passOn(clock, 0);

			expect(clock.pendingTimers).toBe(0);
		});
	});

	describe("when it starts again before the next check", () => {
		it("still asks once a period", async () => {
			await passOn(clock, CHECK_INTERVAL_MS - 1);
			liveness.stop();
			liveness.start();

			await passOn(clock, CHECK_INTERVAL_MS);

			expect(client.checks).toBe(1);
		});
	});
});
