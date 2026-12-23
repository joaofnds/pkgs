import { broadcastThresholdMs } from "@joaofnds/flume";
import { MIN_LEASE_MS } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { ending } from "../readings/ending";
import { unknownGapsOf } from "../readings/unknown-gaps-of";
import { finishLossRecords } from "../setups/finish-loss-records";
import { PausedRefresher } from "../setups/paused-refresher";
import { refreshingCache } from "../setups/refreshing-cache";
import { refreshingOnOneSlot } from "../setups/refreshing-on-one-slot";
import { LONGEST_SWEEP_PERIOD_MS } from "../sweep-period";

/** A broadcast position goes dead after three leases without a read or an extension, and another instance's sweeps, a period apart, must see it so twice. */
const DEAD_AND_REMOVED_WITHIN_MS =
	broadcastThresholdMs(MIN_LEASE_MS) + 2 * LONGEST_SWEEP_PERIOD_MS;
const ONE_UNKNOWN_GAP = [{ subscription: "refresh-cache", count: 1 }];

export const broadcastRecreationCases = {
	"creates a broadcast position deleted while its instance runs again at new messages, and reports a gap of unknown size":
		async (fixture: ContractFixture) => {
			const { app, probe, handler, refresh } = await refreshingCache(fixture);
			await app.emit(fixture.topic, "before");
			await fixture.until(
				"the instance handles the first message",
				() => handler.events.items.length === 1,
			);

			await fixture.resources.deleteInstancePosition("refresh-cache", app);
			await fixture.poll(
				"the instance reports a gap for its deleted position",
				() => probe.gapCalls.length > 0 && unknownGapsOf(app).length > 0,
			);
			await app.emit(fixture.topic, "after");
			await fixture.until(
				"the instance handles the message published after its position came back",
				() => handler.events.items.length === 2,
			);

			assertClaim({
				claim:
					"the subscription keeps running, handles what was published once its position came back, and counts one gap of unknown size",
				actual: {
					state: refresh.state,
					handled: handler.payloads,
					unknown: unknownGapsOf(app),
				},
				expected: {
					state: { status: "running" },
					handled: ["before", "after"],
					unknown: ONE_UNKNOWN_GAP,
				},
			});
		},

	"ends a broadcast subscription retired while its instance runs as retired once its position is deleted, with no gap":
		async (fixture: ContractFixture) => {
			const { app, probe, refresh } = await refreshingCache(fixture);
			await fixture
				.instance()
				.retire([{ topic: fixture.topic, subscription: "refresh-cache" }]);

			await fixture.resources.deleteInstancePosition("refresh-cache", app);
			await fixture.poll(
				"the subscription ends",
				() => refresh.state.status === "terminal",
			);
			await finishLossRecords(app);

			assertClaim({
				claim:
					"the subscription ends as retired, and reports no gap for its deleted position",
				actual: {
					ending: ending(refresh.state),
					gaps: probe.gapCalls.length,
				},
				expected: {
					ending: { reason: "retired" },
					gaps: 0,
				},
			});
		},

	"creates again at new messages the broadcast position another instance removed while its instance was paused past the threshold, and reports a gap of unknown size":
		async (fixture: ContractFixture) => {
			const paused = await PausedRefresher.start(fixture);
			const live = fixture.instance();
			refreshingOnOneSlot(fixture, live, fixture.handler());
			await live.start();
			await paused.hold("before");
			await fixture.poll(
				"another instance removes the paused instance's position",
				() =>
					fixture.resources.instancePositionRemoved(
						"refresh-cache",
						paused.app,
					),
				{ afterMs: DEAD_AND_REMOVED_WITHIN_MS },
			);

			paused.resume();
			await fixture.poll(
				"the resumed instance reports a gap for its removed position",
				() =>
					paused.probe.gapCalls.length > 0 &&
					unknownGapsOf(paused.app).length > 0,
			);
			await paused.app.emit(fixture.topic, "after");
			await fixture.until(
				"the resumed instance handles the message published after its position came back",
				() => paused.handler.payloads.includes("after"),
			);

			assertClaim({
				claim:
					"the subscription keeps running, handles what was published once its position came back, and counts one gap of unknown size",
				actual: {
					state: paused.refresh.state,
					handled: paused.handler.payloads,
					unknown: unknownGapsOf(paused.app),
				},
				expected: {
					state: { status: "running" },
					handled: ["before", "after"],
					unknown: ONE_UNKNOWN_GAP,
				},
			});
		},

	"ends a broadcast subscription retired while its instance was paused as retired once it resumes, with no gap":
		async (fixture: ContractFixture) => {
			const paused = await PausedRefresher.start(fixture);
			await paused.hold("before");
			await fixture
				.instance()
				.retire([{ topic: fixture.topic, subscription: "refresh-cache" }]);
			await fixture.poll(
				"the retire removes the paused instance's position",
				() =>
					fixture.resources.instancePositionRemoved(
						"refresh-cache",
						paused.app,
					),
			);

			paused.resume();
			await fixture.poll(
				"the resumed subscription ends",
				() => paused.refresh.state.status === "terminal",
			);
			await finishLossRecords(paused.app);

			assertClaim({
				claim:
					"the subscription ends as retired, and reports no gap for its removed position",
				actual: {
					ending: ending(paused.refresh.state),
					gaps: paused.probe.gapCalls.length,
				},
				expected: {
					ending: { reason: "retired" },
					gaps: 0,
				},
			});
		},
};
