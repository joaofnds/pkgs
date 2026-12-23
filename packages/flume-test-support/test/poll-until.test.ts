import { beforeEach, describe, expect, it } from "bun:test";
import { FakeClock } from "@joaofnds/flume/testing";
import { ConditionUnmetError } from "../src/condition-unmet-error";
import { elapsed } from "../src/elapsed";
import { pollUntil } from "../src/poll-until";
import { rejectionOf } from "../src/rejection-of";
import { runOnClock } from "../src/run-on-clock";
import { anError } from "./an-error";
import { RecordedChecks } from "./recorded-checks";

describe(pollUntil, () => {
	let clock: FakeClock;

	beforeEach(() => {
		clock = new FakeClock();
	});

	it("resolves once the condition holds", async () => {
		let checks = 0;

		await runOnClock(
			clock,
			pollUntil("the third check", () => ++checks === 3, 1_000, clock),
		);

		expect(checks).toBe(3);
	});

	it("waits on an asynchronous condition", async () => {
		let checks = 0;

		await runOnClock(
			clock,
			pollUntil("the second check", async () => ++checks === 2, 1_000, clock),
		);

		expect(checks).toBe(2);
	});

	it("checks until its time is up, then rejects naming the condition", async () => {
		const checks = new RecordedChecks(clock, () => false);

		const rejection = await rejectionOf(
			runOnClock(clock, pollUntil("never", checks.met, 30, clock)),
		);

		expect([checks.checkedAt, rejection]).toEqual([
			[0, 10, 20, 30],
			anError(ConditionUnmetError, { condition: "never", withinMs: 30 }),
		]);
	});

	it("takes the answer of the check it makes as its time runs out", async () => {
		const checks = new RecordedChecks(clock, async () => {
			await elapsed(20, clock);
			return clock.monotonicNow() >= 50;
		});

		await runOnClock(clock, pollUntil("the read holds", checks.met, 30, clock));

		expect(checks.checkedAt).toEqual([0, 30]);
	});

	it("leaves no timer on the clock once the condition holds", async () => {
		await pollUntil("the first check", async () => true, 30, clock);

		expect(clock.pendingTimers).toBe(0);
	});

	it("rejects with a check's failure", async () => {
		const failure = new Error("the stream is gone");

		const rejection = await rejectionOf(
			pollUntil(
				"the read holds",
				async () => {
					throw failure;
				},
				1_000,
				clock,
			),
		);

		expect(rejection).toBe(failure);
	});

	describe("when a check goes unanswered for as long as the condition may take", () => {
		it("rejects naming the condition", async () => {
			let endedAt = 0;
			const polling = pollUntil(
				"the read holds",
				() => new Promise(() => {}),
				30,
				clock,
			).finally(() => {
				endedAt = clock.monotonicNow();
			});

			const rejection = await rejectionOf(runOnClock(clock, polling));

			expect([endedAt, rejection]).toEqual([
				30,
				anError(ConditionUnmetError, {
					condition: "the read holds",
					withinMs: 30,
				}),
			]);
		});
	});
});
