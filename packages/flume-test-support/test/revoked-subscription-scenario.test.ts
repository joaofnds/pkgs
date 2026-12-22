import { beforeEach, describe, expect, it } from "bun:test";
import { Topic, TopologyLostError } from "@joaofnds/flume";
import { FakeClock, FakeServer } from "@joaofnds/flume/testing";
import { ConditionUnmetError } from "../src/condition-unmet-error";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { revokedSubscriptionScenario } from "../src/revoked-subscription-scenario";
import { anError } from "./an-error";
import { droppingAcknowledgements } from "./dropping-acknowledgements";
import { rejectionOf } from "./rejection-of";
import { runOnClock } from "./run-on-clock";
import { serverRevokedSubscriptionControls } from "./server-revoked-subscription-controls";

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
			revokedSubscriptionScenario(
				serverRevokedSubscriptionControls(server, clock),
			),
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

	describe("when the broker confirms acknowledgements it does not take", () => {
		it("fails the run, since deliveries stay pending", async () => {
			const controls = serverRevokedSubscriptionControls(server, clock);

			const failure = await rejectionOf(
				runOnClock(
					clock,
					revokedSubscriptionScenario({
						...controls,
						broker: droppingAcknowledgements(controls.broker, () => true),
					}),
				),
			);

			expect(failure).toEqual(
				anError(ConditionUnmetError, {
					condition: "the broker holds no delivery pending",
				}),
			);
		});
	});

	describe("when the revoke also removes the kept topic's broadcast position", () => {
		it("rejects with that position", async () => {
			const controls = serverRevokedSubscriptionControls(server, clock);
			let liveInstance: string | undefined;

			const run = runOnClock(
				clock,
				revokedSubscriptionScenario({
					...controls,
					revoke: async () => {
						await controls.revoke();
						const [{ subscription, instanceId }] = server.instancePositions(
							new Topic(controls.topics.kept),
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
