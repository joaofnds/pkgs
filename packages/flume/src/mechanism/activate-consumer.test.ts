import { describe, expect, it } from "bun:test";
import { PreparedConsumer } from "../ports/consumer";
import { ConsumerRollbackFailedError } from "../ports/consumer-rollback-failed-error";
import { anError } from "../test-support/an-error";
import { rejectionOf } from "../test-support/rejection-of";
import { activateConsumer } from "./activate-consumer";
import { ConsumerLifetime } from "./consumer-lifetime";

class ScriptedConsumer implements PreparedConsumer {
	readonly lifetime = new ConsumerLifetime("starting");
	stopped = false;

	private readonly activation?: Error;
	private readonly rollback?: Error;

	constructor(
		failures: { readonly activation?: Error; readonly rollback?: Error } = {},
	) {
		this.activation = failures.activation;
		this.rollback = failures.rollback;
	}

	async activate(): Promise<void> {
		if (this.activation) throw this.activation;
	}

	async stop(): Promise<void> {
		this.stopped = true;
		if (this.rollback) throw this.rollback;
	}
}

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

		it("names the activation failure and the rollback failure when the stop fails too", async () => {
			const refused = new Error("activation refused");
			const unclosed = new Error("close failed");
			const prepared = new ScriptedConsumer({
				activation: refused,
				rollback: unclosed,
			});

			const failure = await rejectionOf(activateConsumer(prepared));

			expect(failure).toEqual(
				anError(ConsumerRollbackFailedError, {
					failure: refused,
					rollback: unclosed,
					cause: refused,
				}),
			);
		});
	});
});
