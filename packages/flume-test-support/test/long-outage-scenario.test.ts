import { beforeEach, describe, expect, it } from "bun:test";
import { Topic } from "@joaofnds/flume";
import {
	FakeBroker,
	FakeClock,
	FakeRandom,
	FakeServer,
} from "@joaofnds/flume/testing";
import {
	LongOutageControls,
	longOutageScenario,
} from "../src/long-outage-scenario";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { tappedBroker } from "../src/tapped-broker";
import { anError } from "./an-error";
import { overridingSettlements } from "./overriding-settlements";
import { rejectionOf } from "./rejection-of";
import { runOnClock } from "./run-on-clock";
import { serverBroadcastPositions } from "./server-broadcast-positions";

const TOPIC = new Topic("orders");
const SAMPLE_EVERY_MS = 1_000;
const PUBLISH_WINDOW = 64;
/** The ids the server gives the first two events it stores. */
const FIRST_ID = "1";
const SECOND_ID = "2";

function controlsOn(server: FakeServer, clock: FakeClock): LongOutageControls {
	const connected: FakeBroker[] = [];
	return {
		clock,
		random: new FakeRandom(),
		topic: TOPIC.name,
		leaseMs: 5_000,
		outageMs: 2 * SAMPLE_EVERY_MS,
		sampleEveryMs: SAMPLE_EVERY_MS,
		settleWithinMs: 2_000,
		broker: (instance) => {
			const broker = server.connect(instance);
			connected.push(broker);
			return broker;
		},
		storedEvents: { has: async () => false },
		positions: serverBroadcastPositions(server),
		heapAfterCollection: () => 0,
		cut: () => {
			for (const broker of connected) broker.dropConnection();
		},
		restore: () => {
			for (const broker of connected) broker.restoreConnection();
		},
	};
}

describe(longOutageScenario, () => {
	let clock: FakeClock;
	let server: FakeServer;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
	});

	it("samples the heap after a collection once per sample period of the outage", async () => {
		let samples = 0;

		const { heapSamples } = await runOnClock(
			clock,
			longOutageScenario({
				...controlsOn(server, clock),
				outageMs: 3 * SAMPLE_EVERY_MS,
				heapAfterCollection: () => {
					samples += 1;
					return samples;
				},
			}),
		);

		expect(heapSamples).toEqual([1, 2, 3]);
	});

	it("emits a publish window each second of the outage and has every emit refused as disconnected", async () => {
		const { outageOutcomes } = await runOnClock(
			clock,
			longOutageScenario(controlsOn(server, clock)),
		);

		expect(outageOutcomes).toEqual({ disconnected: 2 * PUBLISH_WINDOW });
	});

	it("holds every slot through the outage with an emit confirmed before it", async () => {
		const { confirmedBeforeOutage, heldSlots } = await runOnClock(
			clock,
			longOutageScenario(controlsOn(server, clock)),
		);

		expect({ confirmedBeforeOutage, heldSlots }).toEqual({
			confirmedBeforeOutage: 4,
			heldSlots: 4,
		});
	});

	it("lets the broker deliver again what its handlers hold past the lease", async () => {
		const controls = controlsOn(server, clock);
		const firstRedelivered = Promise.withResolvers<string>();

		await runOnClock(
			clock,
			longOutageScenario({
				...controls,
				outageMs: controls.leaseMs + SAMPLE_EVERY_MS,
				broker: (instance) =>
					tappedBroker(controls.broker(instance), {
						delivered: (sub, message) => {
							if (sub.name !== "receipt") return message;
							if (message.deliveryCount > 1)
								firstRedelivered.resolve(message.id);
							if (message.id === FIRST_ID) return message;

							return overridingSettlements(message, {
								ack: async () => {
									await firstRedelivered.promise;
									await message.ack();
								},
							});
						},
					}),
			}),
		);

		expect(await firstRedelivered.promise).toBe(SECOND_ID);
	});

	describe("when the outage is shorter than two sample periods", () => {
		it("refuses to run", async () => {
			const refusal = await rejectionOf(
				runOnClock(
					clock,
					longOutageScenario({
						...controlsOn(server, clock),
						outageMs: SAMPLE_EVERY_MS,
					}),
				),
			);

			expect(refusal).toEqual(expect.any(RangeError));
		});
	});

	describe("when the outage is not a whole number of sample periods", () => {
		it("refuses to run", async () => {
			const refusal = await rejectionOf(
				runOnClock(
					clock,
					longOutageScenario({
						...controlsOn(server, clock),
						outageMs: 2.5 * SAMPLE_EVERY_MS,
					}),
				),
			);

			expect(refusal).toEqual(expect.any(RangeError));
		});
	});

	describe("when the broker no longer holds the live instance's broadcast position", () => {
		it("fails the run with that position", async () => {
			const failure = await rejectionOf(
				runOnClock(
					clock,
					longOutageScenario({
						...controlsOn(server, clock),
						positions: { has: async () => false },
					}),
				),
			);

			expect(failure).toEqual(anError(LostBroadcastPositionError));
		});
	});
});
