import { DeliveryMode } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import {
	STOP_DEADLINE_MS,
	stoppingWhileHandling,
} from "../setups/stopping-while-handling";

export const stopCases = {
	"acknowledges a handler that finishes while its instance stops, so no instance runs its event again":
		async (fixture: ContractFixture) => {
			const { stopped, probe, running, live, survivor } =
				await stoppingWhileHandling(fixture);

			const stopping = stopped.stop();
			await fixture.poll("the stopping instance stops its consumer", () =>
				stopped
					.status()
					.subscriptions.every(({ state }) => state.status === "stopping"),
			);
			running.open();
			await stopping;
			await fixture.resources.nothingPending("charge");
			await live.emit(fixture.topic, 2);
			await fixture.until(
				"the survivor handles the later event",
				() => survivor.events.items.length >= 1,
			);

			assertClaim({
				claim:
					"the stopping instance reports the event it finished handled, and the survivor handles only the later one",
				actual: {
					handled: probe.handledCalls.length,
					survivor: survivor.payloads,
				},
				expected: { handled: 1, survivor: [2] },
			});
		},

	"hands a competing delivery whose handler still runs at the stop cutoff to a surviving instance as its next attempt":
		async (fixture: ContractFixture) => {
			const { stopped, running, survivor } =
				await stoppingWhileHandling(fixture);

			await stopped.stop();
			await fixture.until(
				"the survivor receives the event",
				() => survivor.events.items.length === 1,
			);
			running.open();

			assertClaim({
				claim: "the survivor receives the event as attempt 2",
				actual: survivor.deliveryCounts,
				expected: [2],
			});
		},

	"settles nothing for a handler that finishes after its instance stopped, reports it, and delivers its event again":
		async (fixture: ContractFixture) => {
			const { stopped, probe, running, survivor } =
				await stoppingWhileHandling(fixture);

			await stopped.stop();
			running.open();
			await fixture.until(
				"the survivor receives the event",
				() => survivor.events.items.length === 1,
			);
			await fixture.poll(
				"the stopped instance reports the late end",
				() => probe.ackFailedCalls.length === 1,
			);

			assertClaim({
				claim:
					"the stopped instance reports the late end as an unconfirmed acknowledgement and handles nothing, and the survivor runs the event again",
				actual: {
					handled: probe.handledCalls.length,
					ackFailed: probe.ackFailedCalls.map(({ error }) => error.name),
					survivor: survivor.deliveryCounts,
				},
				expected: {
					handled: 0,
					ackFailed: ["SettlementUnconfirmedError"],
					survivor: [2],
				},
			});
		},

	"drops a broadcast delivery whose handler still runs at the stop cutoff, and reports it dropped as stopped":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const running = fixture.holds.gate();
			const handler = fixture.handler(() => running.passed);
			const app = fixture.instance({
				probe,
				stopDeadlineMs: STOP_DEADLINE_MS,
			});
			app.topic(fixture.topic);
			app.on({ topic: fixture.topic, subscription: "refresh-cache" }, handler, {
				delivery: DeliveryMode.Broadcast,
			});
			await app.start();
			await app.emit(fixture.topic, 1);
			await fixture.until(
				"the instance runs the event",
				() => handler.events.items.length === 1,
			);

			await app.stop();
			running.open();

			assertClaim({
				claim: "the stop drops the running broadcast delivery as stopped",
				actual: probe.droppedCalls.map((call) => call.cause),
				expected: ["stopped"],
			});
		},
};
