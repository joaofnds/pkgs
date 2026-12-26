import { describe, expect, it } from "bun:test";

import { rejectionOf } from "@joaofnds/flume-test-support";
import { FakeClock } from "@joaofnds/flume/testing";

import { DeduplicationWaitExceededError } from "./deduplication-wait-exceeded-error";
import { RedisDeduplicationPool } from "./redis-deduplication-pool";
import { poolOf, WAIT_LIMIT_MS } from "./test-support/pool-of";
import { SpyLink } from "./test-support/spy-link";

describe(RedisDeduplicationPool, () => {
	it("lends an open link ahead of one that is reconnecting", async () => {
		const open = new SpyLink({ name: "open", isOpen: true });
		const reconnecting = new SpyLink({ name: "reconnecting", isOpen: false });
		const pool = poolOf([open, reconnecting]);

		const lent = await pool.run(async (link) => link.name);

		expect(lent).toBe("open");
	});

	it("lends a link again once its section finished", async () => {
		const pool = poolOf([new SpyLink({ name: "only", isOpen: true })]);
		await pool.run(async () => "stored");

		const lent = await pool.run(async (link) => link.name);

		expect(lent).toBe("only");
	});

	it("clears the watch of a link whose section failed", async () => {
		const link = new SpyLink({ name: "only", isOpen: true });
		const pool = poolOf([link]);

		await rejectionOf(pool.run(() => Promise.reject(new Error("refused"))));

		expect(link.unwatched).toBe(1);
	});

	it("sends no watch clearing after a section that finished", async () => {
		const link = new SpyLink({ name: "only", isOpen: true });
		const pool = poolOf([link]);

		await pool.run(async () => "stored");

		expect(link.unwatched).toBe(0);
	});

	describe("when every link is lent", () => {
		it("lends the first one given back to the section that waited longest", async () => {
			const pool = poolOf([new SpyLink({ name: "only", isOpen: true })]);
			const holding = Promise.withResolvers<void>();
			const ran: string[] = [];
			const sections = [
				pool.run(() => holding.promise),
				pool.run(async () => ran.push("first")),
				pool.run(async () => ran.push("second")),
			];

			holding.resolve();
			await Promise.all(sections);

			expect(ran).toEqual(["first", "second"]);
		});

		it("rejects a section that waited past the limit", async () => {
			const clock = new FakeClock();
			const pool = poolOf([new SpyLink({ name: "only", isOpen: true })], clock);
			void pool.run(() => Promise.withResolvers<void>().promise);
			const refusal = rejectionOf(pool.run(async () => "ran"));

			clock.advance(WAIT_LIMIT_MS);

			expect(await refusal).toEqual(
				new DeduplicationWaitExceededError(WAIT_LIMIT_MS),
			);
		});

		it("lends the link past a section that gave up waiting for it", async () => {
			const clock = new FakeClock();
			const pool = poolOf([new SpyLink({ name: "only", isOpen: true })], clock);
			const holding = Promise.withResolvers<void>();
			void pool.run(() => holding.promise);
			const refusal = rejectionOf(pool.run(async () => "gave up"));
			clock.advance(WAIT_LIMIT_MS);
			await refusal;
			const waiting = pool.run(async () => "ran");

			holding.resolve();

			expect(await waiting).toBe("ran");
		});

		it("keeps no timer for a section that was lent a link", async () => {
			const clock = new FakeClock();
			const pool = poolOf([new SpyLink({ name: "only", isOpen: true })], clock);

			await Promise.all([
				pool.run(async () => "first"),
				pool.run(async () => "second"),
			]);

			expect(clock.pendingTimers).toBe(0);
		});
	});

	describe("when no open one is idle", () => {
		it("lends a reconnecting link", async () => {
			const pool = poolOf([
				new SpyLink({ name: "reconnecting", isOpen: false }),
			]);

			const lent = await pool.run(async (link) => link.name);

			expect(lent).toBe("reconnecting");
		});
	});
});
