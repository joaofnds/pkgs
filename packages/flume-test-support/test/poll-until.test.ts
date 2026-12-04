import { describe, expect, it } from "bun:test";
import { ConditionUnmetError, pollUntil } from "../src/index";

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

	it("rejects naming the condition once its time is up", async () => {
		const outcome = pollUntil("never", () => false, 30).catch(
			(error: unknown) => error,
		);

		expect(await outcome).toMatchObject({
			name: "ConditionUnmetError",
			condition: "never",
			withinMs: 30,
		});
		expect(await outcome).toBeInstanceOf(ConditionUnmetError);
	});
});
