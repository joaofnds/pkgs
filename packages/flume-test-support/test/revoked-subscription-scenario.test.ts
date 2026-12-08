import { describe, expect, it } from "bun:test";
import { SystemClock, Topic, TopologyLostError } from "@joaofnds/flume";
import { FakeBroker, FakeServer } from "@joaofnds/flume/testing";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import {
	RevokedSubscriptionControls,
	revokedSubscriptionScenario,
} from "../src/revoked-subscription-scenario";
import { anError } from "./an-error";
import { rejectionOf } from "./rejection-of";
import { serverBroadcastPositions } from "./server-broadcast-positions";

const REVOKED = "orders";
const KEPT = "invoices";

/** Runs the scenario on a fake server, where the revoke ends every consumer of the revoked topic as lost, standing in for a broker refusing its reads. */
function controlsOn(server: FakeServer): RevokedSubscriptionControls {
	const brokers: FakeBroker[] = [];

	return {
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
	it("reports the revoked subscription ended with its cause and the kept one taking an event emitted afterwards", async () => {
		const evidence = await revokedSubscriptionScenario(
			controlsOn(new FakeServer({ clock: new SystemClock() })),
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
	}, 20_000);

	describe("when the revoke also removes the kept topic's broadcast position", () => {
		it("rejects with that position", async () => {
			const server = new FakeServer({ clock: new SystemClock() });
			const controls = controlsOn(server);
			let liveInstance: string | undefined;

			const run = revokedSubscriptionScenario({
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
			});

			expect(await rejectionOf(run)).toEqual(
				anError(LostBroadcastPositionError, {
					position: expect.objectContaining({ instanceId: liveInstance }),
				}),
			);
		}, 20_000);
	});
});
