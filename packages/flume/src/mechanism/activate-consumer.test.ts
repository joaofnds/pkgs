import { describe, expect, it } from "bun:test";

import { RollbackFailedError } from "../ports/rollback-failed-error";
import { anError } from "../test-support/an-error";
import { rejectionOf } from "../test-support/rejection-of";
import { ScriptedConsumer } from "../test-support/scripted-consumer";
import { activateConsumer } from "./activate-consumer";

describe(activateConsumer, () => {
	it("returns the activated consumer", async () => {
		const prepared = new ScriptedConsumer();

		const running = await activateConsumer(prepared);

		expect(running).toBe(prepared);
	});

	it("leaves the activated consumer running", async () => {
		const prepared = new ScriptedConsumer();

		await activateConsumer(prepared);

		expect(prepared.stopped).toBe(false);
	});

	describe("when activation fails", () => {
		it("rejects with the activation failure", async () => {
			const refused = new Error("activation refused");
			const prepared = new ScriptedConsumer({ activation: refused });

			const failure = await rejectionOf(activateConsumer(prepared));

			expect(failure).toBe(refused);
		});

		it("stops the consumer", async () => {
			const prepared = new ScriptedConsumer({
				activation: new Error("activation refused"),
			});

			await rejectionOf(activateConsumer(prepared));

			expect(prepared.stopped).toBe(true);
		});

		describe("when the stop fails too", () => {
			it("names the activation failure and the rollback failure", async () => {
				const refused = new Error("activation refused");
				const unclosed = new Error("close failed");
				const prepared = new ScriptedConsumer({
					activation: refused,
					rollback: unclosed,
				});

				const failure = await rejectionOf(activateConsumer(prepared));

				expect(failure).toEqual(
					anError(RollbackFailedError, {
						failure: refused,
						rollback: unclosed,
						cause: refused,
					}),
				);
			});
		});
	});
});
