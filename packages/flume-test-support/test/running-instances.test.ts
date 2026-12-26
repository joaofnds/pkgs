import { beforeEach, describe, expect, it } from "bun:test";

import { FakeServer } from "@joaofnds/flume/testing";

import { LedgerInstance } from "../src/ledger-instance";
import { rejectionOf } from "../src/rejection-of";
import { RunningInstances } from "../src/running-instances";
import { LedgerHarness } from "./ledger-harness";

describe(RunningInstances, () => {
	let server: FakeServer;
	let harness: LedgerHarness;
	let running: RunningInstances;

	beforeEach(() => {
		server = new FakeServer();
		harness = new LedgerHarness({ server });
		running = new RunningInstances();
	});

	describe("stopAll", () => {
		it("leaves an instance that was already stopped alone", async () => {
			const app = harness.instance();
			await running.start(app);
			await running.stop(app);
			app.broker.failClosesWith(new Error("closed twice"));

			const stopped = await running.stopAll();

			expect(stopped).toBeUndefined();
		});

		describe("when an instance fails to stop", () => {
			const refusal = new Error("the broker refused to close");
			let failing: LedgerInstance;
			let next: LedgerInstance;

			beforeEach(async () => {
				const refused = harness.instance();
				refused.broker.failClosesWith(refusal);
				failing = refused;
				next = harness.instance();
				await running.start(failing);
				await running.start(next);
			});

			it("stops the instances after it", async () => {
				await rejectionOf(running.stopAll());

				expect(next.flume.status().connected).toBe(false);
			});

			it("rejects with that failure", async () => {
				expect(await rejectionOf(running.stopAll())).toMatchObject({
					errors: [refusal],
				});
			});
		});
	});
});
