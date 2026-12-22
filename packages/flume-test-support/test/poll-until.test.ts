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
