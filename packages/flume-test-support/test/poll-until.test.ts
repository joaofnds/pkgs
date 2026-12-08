import { describe, expect, it } from "bun:test";
import { SystemClock } from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import { ConditionUnmetError, pollUntil } from "../src/index";
import { rejectionOf } from "./rejection-of";

describe(pollUntil, () => {
	it("resolves once the condition holds", async () => {
		let checks = 0;

		await pollUntil("the third check", () => ++checks === 3, 1_000);

		expect(checks).toBe(3);
	});

	it("waits on an asynchronous condition", async () => {
		let checks = 0;

		await pollUntil("the second check", async () => ++checks === 2, 1_000);

		expect(checks).toBe(2);
	});

	it("checks until its time is up, then rejects naming the condition", async () => {
		const clock = new FakeClock();
		let checks = 0;
		let outcome: unknown = "pending";
		pollUntil("never", () => ++checks < 0, 30, clock).catch((error) => {
			outcome = error;
		});

		const pendingAt = [];
		for (let elapsedMs = 0; elapsedMs < 30; elapsedMs += 10) {
			await nextTurn();
			pendingAt.push(outcome);
			clock.advance(10);
		}
		await nextTurn();

		expect([pendingAt, checks, outcome]).toEqual([
			["pending", "pending", "pending"],
			4,
			expect.objectContaining({
				constructor: ConditionUnmetError,
				condition: "never",
				withinMs: 30,
			}),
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
				new FakeClock(),
			),
		);

		expect(rejection).toBe(failure);
	});
});

function nextTurn(): Promise<void> {
	return new Promise((resolve) => new SystemClock().after(0, resolve));
}
