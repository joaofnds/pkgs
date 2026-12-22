import { beforeEach, describe, expect, it } from "bun:test";
import { Topic } from "@joaofnds/flume";
import {
	FakeBroker,
	FakeClock,
	FakeRandom,
	FakeServer,
} from "@joaofnds/flume/testing";
import {
	DeliveryEvidenceControls,
	deliveryEvidenceScenario,
} from "../src/delivery-evidence-scenario";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { pollUntil } from "../src/poll-until";
import { anError } from "./an-error";
import { rejectionOf } from "./rejection-of";
import { runOnClock } from "./run-on-clock";
import { serverBroadcastPositions } from "./server-broadcast-positions";

const LEASE_MS = 5_000;
const TOPIC = new Topic("orders");

/** Runs the scenario on a fake server, where the cut drops every connection the first instance opened. */
function controlsOn(
	server: FakeServer,
	clock: FakeClock,
): Omit<DeliveryEvidenceControls, "interruptBeforeAck"> {
	const initial: FakeBroker[] = [];

	return {
		clock,
		random: new FakeRandom(),
		topic: TOPIC.name,
		leaseMs: LEASE_MS,
		settleWithinMs: LEASE_MS + 1_000,
		storedEvents: { has: async () => false },
		positions: serverBroadcastPositions(server),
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

/** Removes the instance's broadcast position as soon as it creates one, as a broker removing a live instance's position would. */
async function removeOnceCreated(
	server: FakeServer,
	clock: FakeClock,
	instanceId: string,
): Promise<void> {
	const created = () =>
		server
			.instancePositions(TOPIC, 0)
			.filter((position) => position.instanceId === instanceId);

	await pollUntil(
		"the instance creates its broadcast position",
		() => created().length > 0,
		5_000,
		clock,
	);

	for (const { subscription } of created())
		server.deleteInstancePosition({ subscription, instanceId });
}

describe(deliveryEvidenceScenario, () => {
	let clock: FakeClock;
	let server: FakeServer;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
	});

	describe("when the broker is cut once every event is settled", () => {
		it("reports one effect for the normal event and one parked record for the poisoned one", async () => {
			const evidence = await runOnClock(
				clock,
				deliveryEvidenceScenario({
					...controlsOn(server, clock),
					interruptBeforeAck: false,
				}),
			);

			expect(evidence).toEqual({
				normal: { deliveries: 1, effects: 1, parking: 0 },
				parked: { deliveries: 1, effects: 0, parking: 1 },
				interrupted: { deliveries: 0, effects: 0, parking: 0 },
			});
		});
	});

	describe("when the broker is cut while a handler runs, before its event is acknowledged", () => {
		it("reports that event delivered again and taking effect once", async () => {
			const evidence = await runOnClock(
				clock,
				deliveryEvidenceScenario({
					...controlsOn(server, clock),
					interruptBeforeAck: true,
				}),
			);

			expect(evidence).toEqual({
				normal: { deliveries: 1, effects: 1, parking: 0 },
				parked: { deliveries: 1, effects: 0, parking: 1 },
				interrupted: { deliveries: 2, effects: 1, parking: 0 },
			});
		});
	});

	describe("when the restarted instance's broadcast position is removed", () => {
		it("rejects with that position", async () => {
			const controls = controlsOn(server, clock);
			let restarted: string | undefined;
			let removal: Promise<void> | undefined;

			const run = runOnClock(
				clock,
				deliveryEvidenceScenario({
					...controls,
					interruptBeforeAck: false,
					broker: (phase) => (instance) => {
						if (phase === "restart") {
							restarted = instance.id;
							removal = removeOnceCreated(server, clock, instance.id);
						}
						return controls.broker(phase)(instance);
					},
				}),
			);

			expect(await rejectionOf(run)).toEqual(
				anError(LostBroadcastPositionError, {
					position: expect.objectContaining({ instanceId: restarted }),
				}),
			);
			await removal;
		});
	});

	describe("when it interrupts a handler and its settle bound does not exceed the lease", () => {
		it("refuses to run", async () => {
			let cuts = 0;

			const refusal = await rejectionOf(
				runOnClock(
					clock,
					deliveryEvidenceScenario({
						...controlsOn(server, clock),
						interruptBeforeAck: true,
						settleWithinMs: LEASE_MS,
						cut: async () => {
							cuts += 1;
						},
					}),
				),
			);

			expect([refusal, cuts]).toEqual([expect.any(RangeError), 0]);
		});
	});
});
