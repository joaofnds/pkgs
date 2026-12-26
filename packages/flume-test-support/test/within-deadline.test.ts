import { describe, expect, it } from "bun:test";

import { FakeClock } from "@joaofnds/flume/testing";

import { ConditionUnmetError, withinDeadline } from "../src/index";
import { rejectionOf } from "../src/rejection-of";

describe(withinDeadline, () => {
	it("resolves with what its work resolves to", async () => {
		const result = await withinDeadline(
			"the work finishes",
			async () => "done",
			1_000,
			new FakeClock(),
		);

		expect(result).toBe("done");
	});

	it("aborts its work at the deadline naming the condition, then settles as the work does", async () => {
		const clock = new FakeClock();
		const outcome = withinDeadline(
			"the work finishes",
			async (signal) => {
				await new Promise((resolve) =>
					signal.addEventListener("abort", resolve, { once: true }),
				);
				throw new Error("the work stopped unfinished", {
					cause: signal.reason,
				});
			},
			30,
			clock,
		);

		clock.advance(30);

		expect(await rejectionOf(outcome)).toEqual(
			expect.objectContaining({
				message: "the work stopped unfinished",
				cause: expect.objectContaining({
					constructor: ConditionUnmetError,
					condition: "the work finishes",
					withinMs: 30,
				}),
			}),
		);
	});

	it("leaves its work's signal alone once the work settles", async () => {
		const clock = new FakeClock();
		let signal: AbortSignal | undefined;
		await withinDeadline(
			"the work finishes",
			async (given) => {
				signal = given;
			},
			30,
			clock,
		);

		clock.advance(30);

		expect([signal?.aborted, clock.pendingTimers]).toEqual([false, 0]);
	});

	describe("when its work fails", () => {
		it("rejects with the failure", async () => {
			const failure = new Error("the work failed");

			const rejection = await rejectionOf(
				withinDeadline(
					"the work finishes",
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
});
