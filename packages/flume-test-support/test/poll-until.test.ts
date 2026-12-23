import { beforeEach, describe, expect, it } from "bun:test";
import { FakeClock } from "@joaofnds/flume/testing";
import { ConditionUnmetError, pollUntil } from "../src/index";
import { anError } from "./an-error";
import { rejectionOf } from "./rejection-of";
import { runOnClock } from "./run-on-clock";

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
		const checkedAt: number[] = [];
		const never = () => {
			checkedAt.push(clock.monotonicNow());
			return false;
		};

		const rejection = await rejectionOf(
			runOnClock(clock, pollUntil("never", never, 30, clock)),
		);

		expect([checkedAt, rejection]).toEqual([
			[0, 10, 20, 30],
			anError(ConditionUnmetError, { condition: "never", withinMs: 30 }),
		]);
	});

	it("rejects naming the condition when a check goes unanswered for as long as the condition may take", async () => {
		const unanswered = () => new Promise<boolean>(() => {});
		let endedAt = 0;
		const polling = pollUntil("the read holds", unanswered, 30, clock).finally(
			() => {
				endedAt = clock.monotonicNow();
			},
		);

		const rejection = await rejectionOf(runOnClock(clock, polling));

		expect([endedAt, rejection]).toEqual([
			30,
			anError(ConditionUnmetError, {
				condition: "the read holds",
				withinMs: 30,
			}),
		]);
	});

	it("takes the answer of the check it makes as its time runs out", async () => {
		const checkedAt: number[] = [];
		const heldAtTheEnd = async () => {
			checkedAt.push(clock.monotonicNow());
			await new Promise<void>((resolve) => clock.after(20, resolve));

			return clock.monotonicNow() >= 50;
		};

		await runOnClock(
			clock,
			pollUntil("the read holds", heldAtTheEnd, 30, clock),
		);

		expect(checkedAt).toEqual([0, 30]);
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
});
