import { describe, expect, it } from "bun:test";
import { SystemClock } from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";
import {
	HungConnectionControls,
	hungConnectionScenario,
} from "../src/hung-connection-scenario";
import { rejectionOf } from "./rejection-of";

const LEASE_MS = 5_000;

function controlsOn(
	server: FakeServer,
	hang: () => Promise<void>,
): HungConnectionControls {
	return {
		topic: "orders",
		leaseMs: LEASE_MS,
		deliverWithinMs: LEASE_MS + 1_000,
		confirmAgainWithinMs: 1_000,
		broker: (instance) => server.connect(instance),
		storedEvents: { has: async () => false },
		hang,
	};
}

describe(hungConnectionScenario, () => {
	describe("when its delivery bound does not exceed the lease", () => {
		it("refuses to run", async () => {
			let hangs = 0;

			const refusal = await rejectionOf(
				hungConnectionScenario({
					...controlsOn(new FakeServer(), async () => {
						hangs += 1;
					}),
					deliverWithinMs: LEASE_MS,
				}),
			);

			expect([refusal, hangs]).toEqual([expect.any(RangeError), 0]);
		});
	});

	describe("when the broker confirms emits on both sides of the hang", () => {
		it("reports each confirmed emit taking effect once", async () => {
			let hangs = 0;

			const { confirmedBeforeHang, confirmedAfterHang, effects } =
				await hungConnectionScenario(
					controlsOn(new FakeServer({ clock: new SystemClock() }), async () => {
						hangs += 1;
					}),
				);

			expect([
				hangs,
				confirmedBeforeHang > 0,
				confirmedAfterHang > 0,
				effects,
			]).toEqual([1, true, true, confirmedBeforeHang + confirmedAfterHang]);
		});
	});
});
