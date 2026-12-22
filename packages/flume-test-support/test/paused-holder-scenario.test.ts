import { beforeEach, describe, expect, it } from "bun:test";
import { Topic } from "@joaofnds/flume";
import {
	FakeClock,
	FakeDeliveredMessage,
	FakeRandom,
	FakeServer,
} from "@joaofnds/flume/testing";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import {
	PausedHolderControls,
	pausedHolderScenario,
} from "../src/paused-holder-scenario";
import { tappedBroker } from "../src/tapped-broker";
import { anError } from "./an-error";
import { rejectionOf } from "./rejection-of";
import { runOnClock } from "./run-on-clock";
import { serverBroadcastPositions } from "./server-broadcast-positions";

const LEASE_MS = 5_000;
const TOPIC = "orders";

/** Runs the scenario on a fake server, where the pause holds every extension the paused instance asks for until it resumes, so its lease ends as a paused process's does. */
function controlsOn(
	server: FakeServer,
	clock: FakeClock,
): PausedHolderControls {
	const held: FakeDeliveredMessage[] = [];
	const releases: (() => void)[] = [];

	return {
		clock,
		random: new FakeRandom(),
		topic: TOPIC,
		leaseMs: LEASE_MS,
		settleWithinMs: LEASE_MS + 2_000,
		storedEvents: { has: async () => false },
		positions: serverBroadcastPositions(server),
		broker: (role) => (instance) => {
			const broker = server.connect(instance);
			if (role === "other") return broker;

			return tappedBroker(broker, {
				delivered: (_sub, message) => {
					if (message instanceof FakeDeliveredMessage) held.push(message);
					return message;
				},
			});
		},
		pause: async () => {
			for (const message of held) releases.push(message.holdExtensionReplies());
		},
		resume: async () => {
			for (const release of releases.splice(0)) release();
		},
	};
}

describe(pausedHolderScenario, () => {
	let clock: FakeClock;
	let server: FakeServer;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
	});

	it("reports the delivery taken by the other instance, the paused one fenced, and its acknowledgement once its handler succeeds", async () => {
		const evidence = await runOnClock(
			clock,
			pausedHolderScenario(controlsOn(server, clock)),
		);

		expect(evidence).toEqual({
			held: { deliveries: 2, effects: 1, parking: 0 },
			extensions: expect.arrayContaining(["fenced"]),
			acknowledgements: 1,
		});
	});

	describe("when the resume removes the other instance's broadcast position", () => {
		it("rejects with that position", async () => {
			const controls = controlsOn(server, clock);
			let liveInstance: string | undefined;

			const run = runOnClock(
				clock,
				pausedHolderScenario({
					...controls,
					resume: async () => {
						await controls.resume();
						const [{ subscription, instanceId }] = server.instancePositions(
							new Topic(TOPIC),
							0,
						);
						liveInstance = instanceId;
						server.deleteInstancePosition({ subscription, instanceId });
					},
				}),
			);

			expect(await rejectionOf(run)).toEqual(
				anError(LostBroadcastPositionError, {
					position: expect.objectContaining({ instanceId: liveInstance }),
				}),
			);
		});
	});

	describe("when its settle bound does not exceed the lease", () => {
		it("refuses to run", async () => {
			let pauses = 0;

			const refusal = await rejectionOf(
				runOnClock(
					clock,
					pausedHolderScenario({
						...controlsOn(server, clock),
						settleWithinMs: LEASE_MS,
						pause: async () => {
							pauses += 1;
						},
					}),
				),
			);

			expect([refusal, pauses]).toEqual([expect.any(RangeError), 0]);
		});
	});
});
