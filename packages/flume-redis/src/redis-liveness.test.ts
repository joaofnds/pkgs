import { beforeEach, describe, expect, it } from "bun:test";
import { SystemClock } from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import { elapsed } from "@joaofnds/flume-test-support";
import { PING_INTERVAL_MS, RedisLiveness } from "./redis-liveness";
import { FakeRedisServerLink } from "./test-support/fake-redis-server-link";

const systemClock = new SystemClock();
const ANSWER_WITHIN_MS = 10_000;

describe(RedisLiveness, () => {
	let clock: FakeClock;
	let link: FakeRedisServerLink;

	beforeEach(async () => {
		clock = new FakeClock();
		link = new FakeRedisServerLink();
		new RedisLiveness({
			connection: link,
			clock,
			answerWithinMs: ANSWER_WITHIN_MS,
		}).watch();
		await link.connect();
	});

	async function pass(ms: number): Promise<void> {
		clock.advance(ms);
		await elapsed(0, systemClock);
	}

	it("keeps a connection whose server answers", async () => {
		for (let period = 0; period < 10; period += 1) await pass(PING_INTERVAL_MS);

		expect(link).toMatchObject({ dials: 1, pings: 10 });
	});

	it("dials again once a ping goes unanswered past its limit", async () => {
		link.fallSilent();
		await pass(PING_INTERVAL_MS);

		await pass(ANSWER_WITHIN_MS);

		expect(link.dials).toBe(2);
	});

	it("keeps a connection whose server answers in the last millisecond of the limit", async () => {
		link.fallSilent();
		await pass(PING_INTERVAL_MS);
		await pass(ANSWER_WITHIN_MS - 1);
		link.answerAgain();
		await pass(0);

		await pass(1);

		expect(link.dials).toBe(1);
	});

	it("counts a refused ping as an answer", async () => {
		link.refusePings();
		await pass(PING_INTERVAL_MS);

		await pass(PING_INTERVAL_MS);

		expect(link).toMatchObject({ dials: 1, pings: 2 });
	});

	it("watches the connection it dialled again", async () => {
		link.fallSilent();
		await pass(PING_INTERVAL_MS);
		await pass(ANSWER_WITHIN_MS);

		await pass(PING_INTERVAL_MS);
		await pass(ANSWER_WITHIN_MS);

		expect(link.dials).toBe(3);
	});

	describe("when the connection breaks while a ping waits", () => {
		it("leaves the redial to the driver", async () => {
			link.fallSilent();
			await pass(PING_INTERVAL_MS);

			link.drop();
			await pass(0);
			await pass(ANSWER_WITHIN_MS);

			expect(link.dials).toBe(1);
		});
	});

	describe("when the connection breaks between pings", () => {
		it("sends no ping until the connection is ready again", async () => {
			link.drop();
			await pass(PING_INTERVAL_MS);
			const whileDown = link.pings;

			await link.connect();
			await pass(PING_INTERVAL_MS);

			expect({ whileDown, afterwards: link.pings }).toEqual({
				whileDown: 0,
				afterwards: 1,
			});
		});
	});

	describe("when the connection is back before the next ping", () => {
		it("still pings once a period", async () => {
			await pass(PING_INTERVAL_MS - 1);
			link.drop();
			await link.connect();

			await pass(PING_INTERVAL_MS);

			expect(link.pings).toBe(1);
		});
	});

	describe("when the connection is closed", () => {
		it("leaves no timer running between pings", () => {
			link.destroy();

			expect(clock.pendingTimers).toBe(0);
		});

		it("leaves no timer running while a ping waits", async () => {
			link.fallSilent();
			await pass(PING_INTERVAL_MS);

			link.destroy();
			await pass(0);

			expect(clock.pendingTimers).toBe(0);
		});
	});
});
