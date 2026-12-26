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

	it("leaves no timer on the clock once the condition holds", async () => {
		await pollUntil("the first check", async () => true, 30, clock);

		expect(clock.pendingTimers).toBe(0);
	});

	describe("when the condition never holds", () => {
		let checks: RecordedChecks;
		let polling: Promise<void>;

		beforeEach(() => {
			checks = new RecordedChecks(clock, () => false);
			polling = runOnClock(clock, pollUntil("never", checks.met, 30, clock));
		});

		it("rejects naming the condition", async () => {
			expect(await rejectionOf(polling)).toEqual(
				anError(ConditionUnmetError, { condition: "never", withinMs: 30 }),
			);
		});

		it("makes its last check as its time runs out", async () => {
			await rejectionOf(polling);

			expect(checks.checkedAfterMs).toEqual([0, 10, 20, 30]);
		});
	});

	describe("when its time runs out while the last check is unanswered", () => {
		it("takes that check's answer", async () => {
			const startMs = clock.monotonicNow();
			const checks = new RecordedChecks(clock, async () => {
				await elapsed(20, clock);
				return clock.monotonicNow() - startMs >= 50;
			});

			await runOnClock(
				clock,
				pollUntil("the read holds", checks.met, 30, clock),
			);

			expect(checks.checkedAfterMs).toEqual([0, 30]);
		});
	});

	describe("when a check fails", () => {
		it("rejects with that failure", async () => {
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
	});

	describe("when a check goes unanswered for as long as the condition may take", () => {
		it("rejects naming the condition", async () => {
			const startMs = clock.monotonicNow();
			let endedAfterMs = 0;
			const polling = pollUntil(
				"the read holds",
				() => new Promise(() => {}),
				30,
				clock,
			).finally(() => {
				endedAfterMs = clock.monotonicNow() - startMs;
			});

			const rejection = await rejectionOf(runOnClock(clock, polling));

			expect([endedAfterMs, rejection]).toEqual([
				30,
				anError(ConditionUnmetError, {
					condition: "the read holds",
					withinMs: 30,
				}),
			]);
		});
	});
});
