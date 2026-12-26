import { broadcastThresholdMs } from "@joaofnds/flume/adapter";
import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";

import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { HELD, HeldBesideShortRuns } from "../handlers/held-beside-short-runs";
import { ending } from "../readings/ending";
import { unknownGapsOf } from "../readings/unknown-gaps-of";
import { BroadcastRefresher } from "../setups/broadcast-refresher";
import { emitNumbered } from "../setups/emit-numbered";
import { PausedRefresher } from "../setups/paused-refresher";
import { refreshingCache } from "../setups/refreshing-cache";
import { refreshingOnOneSlot } from "../setups/refreshing-on-one-slot";
import { SHORTEST_WINDOW_SWEEP_PERIOD_MS } from "../sweep-period";

const SEEN_DEAD_BY_TWO_SWEEPS_MS = 2 * SHORTEST_WINDOW_SWEEP_PERIOD_MS;
const DEAD_AND_REMOVED_WITHIN_MS =
	broadcastThresholdMs(MIN_LEASE_MS) + SEEN_DEAD_BY_TWO_SWEEPS_MS;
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

	"runs beside a handler of a deleted broadcast position only as many events of the new one as that handler leaves slots free":
		async (fixture: ContractFixture) => {
			const runs = new HeldBesideShortRuns(
				fixture.holds.gate().passed,
				fixture.clock,
			);
			const { app, probe, handler } = await BroadcastRefresher.start(
				fixture,
				runs.react,
			);
			await app.emit(fixture.topic, HELD);
			await fixture.until(
				"one of the two slots holds the first message",
				() => handler.events.items.length === 1,
			);
			await fixture.resources.deleteInstancePosition("refresh-cache", app);
			await fixture.poll(
				"the instance reports a gap for its deleted position",
				() => probe.gapCalls.length > 0,
			);

			await emitNumbered(app, fixture.topic, 5);
			await fixture.until(
				"every message of the new position runs beside it",
				() => handler.events.items.length === 6,
			);

			assertClaim({
				claim: "the new position runs its messages one by one in the free slot",
				actual: { handled: handler.payloads, mostAtOnce: runs.mostAtOnce },
				expected: { handled: [HELD, 1, 2, 3, 4, 5], mostAtOnce: 2 },
			});
		},

	"ends a broadcast subscription retired while its instance runs as retired once its position is deleted, with no gap":
		async (fixture: ContractFixture) => {
			const { app, probe, refresh } = await refreshingCache(fixture);
			await fixture.instance().retire([fixture.subscription("refresh-cache")]);

			await fixture.resources.deleteInstancePosition("refresh-cache", app);
			await fixture.poll(
				"the subscription ends",
				() => refresh.state.status === "terminal",
			);
			await app.stop();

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
			await fixture.instance().retire([fixture.subscription("refresh-cache")]);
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
			await paused.app.stop();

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
