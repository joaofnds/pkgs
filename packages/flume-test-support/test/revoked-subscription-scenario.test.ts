import { beforeEach, describe, expect, it } from "bun:test";
import { Topic, TopologyLostError } from "@joaofnds/flume";
import {
	FakeBroker,
	FakeClock,
	FakeRandom,
	FakeServer,
} from "@joaofnds/flume/testing";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import {
	RevokedSubscriptionControls,
	revokedSubscriptionScenario,
} from "../src/revoked-subscription-scenario";
import { anError } from "./an-error";
import { rejectionOf } from "./rejection-of";
import { runOnClock } from "./run-on-clock";
import { serverBroadcastPositions } from "./server-broadcast-positions";

const REVOKED = "orders";
const KEPT = "invoices";

/** Runs the scenario on a fake server, where the revoke ends every consumer of the revoked topic as lost, standing in for a broker refusing its reads. */
function controlsOn(
	server: FakeServer,
	clock: FakeClock,
): RevokedSubscriptionControls {
	const brokers: FakeBroker[] = [];

	return {
		clock,
		random: new FakeRandom(),
		topics: { revoked: REVOKED, kept: KEPT },
		settleWithinMs: 5_000,
		storedEvents: { has: async () => false },
		positions: serverBroadcastPositions(server),
		broker: (instance) => {
			const broker = server.connect(instance);
			brokers.push(broker);
			return broker;
		},
		revoke: async () => {
			for (const broker of brokers)
				broker.lose((sub) => sub.topic.name === REVOKED);
		},
	};
}

describe(revokedSubscriptionScenario, () => {
	let clock: FakeClock;
	let server: FakeServer;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
	});

	it("reports the revoked subscription ended with its cause and the kept one taking an event emitted afterwards", async () => {
		const evidence = await runOnClock(
			clock,
			revokedSubscriptionScenario(controlsOn(server, clock)),
		);

		expect(evidence).toEqual({
			revoked: {
				state: {
					status: "terminal",
					reason: "lost",
					cause: expect.any(TopologyLostError),
				},
				before: { deliveries: 1, effects: 1, parking: 0 },
			},
			kept: {
				state: { status: "running" },
				before: { deliveries: 1, effects: 1, parking: 0 },
				after: { deliveries: 1, effects: 1, parking: 0 },
			},
		});
	});

	describe("when the revoke also removes the kept topic's broadcast position", () => {
		it("rejects with that position", async () => {
			const controls = controlsOn(server, clock);
			let liveInstance: string | undefined;

			const run = runOnClock(
				clock,
				revokedSubscriptionScenario({
					...controls,
					revoke: async () => {
						await controls.revoke();
						const [{ subscription, instanceId }] = server.instancePositions(
							new Topic(KEPT),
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
});
