import { describe, expect, it } from "bun:test";
import { SystemClock } from "@joaofnds/flume";
import { FakeBroker, FakeServer } from "@joaofnds/flume/testing";
import {
	DeliveryEvidenceControls,
	deliveryEvidenceScenario,
} from "../src/delivery-evidence-scenario";

const LEASE_MS = 5_000;

/** Runs the scenario on a fake server, where the cut drops every connection the first instance opened. */
function controlsOn(
	server: FakeServer,
): Omit<DeliveryEvidenceControls, "interruptBeforeAck"> {
	const initial: FakeBroker[] = [];

	return {
		topic: "orders",
		leaseMs: LEASE_MS,
		settleWithinMs: LEASE_MS + 1_000,
		storedEvents: { has: async () => false },
		broker: (phase) => (instance) => {
			const broker = server.connect(instance);
			if (phase === "initial") initial.push(broker);
			return broker;
		},
		cut: async () => {
			for (const broker of initial) broker.dropConnection();
		},
	};
}

describe(deliveryEvidenceScenario, () => {
	describe("when the broker is cut once every event is settled", () => {
		it("reports one effect for the normal event and one parked record for the poisoned one", async () => {
			const evidence = await deliveryEvidenceScenario({
				...controlsOn(new FakeServer({ clock: new SystemClock() })),
				interruptBeforeAck: false,
			});

			expect(evidence).toEqual({
				normal: { deliveries: 1, effects: 1, parking: 0 },
				parked: { deliveries: 1, effects: 0, parking: 1 },
				interrupted: { deliveries: 0, effects: 0, parking: 0 },
			});
		});
	});

	describe("when the broker is cut while a handler runs, before its event is acknowledged", () => {
		it("reports that event delivered again and taking effect once", async () => {
			const evidence = await deliveryEvidenceScenario({
				...controlsOn(new FakeServer({ clock: new SystemClock() })),
				interruptBeforeAck: true,
			});

			expect(evidence).toEqual({
				normal: { deliveries: 1, effects: 1, parking: 0 },
				parked: { deliveries: 1, effects: 0, parking: 1 },
				interrupted: { deliveries: 2, effects: 1, parking: 0 },
			});
		});
	});
});
