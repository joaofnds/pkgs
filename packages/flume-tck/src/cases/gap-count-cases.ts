import { FakeProbe, MIN_RETENTION_AGE_MS } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { NO_GAP } from "../readings/gap-totals";
import { gapTotalsOf } from "../readings/gap-totals-of";
import { reportedGapTotals } from "../readings/reported-gap-totals";
import { declareLateReader } from "../setups/declare-late-reader";
import { emitNumbered } from "../setups/emit-numbered";
import { holdingBroadcastInstance } from "../setups/holding-broadcast-instance";
import { SHORTEST_WINDOW } from "../shortest-retention";
import { LONGEST_SWEEP_PERIOD_MS } from "../sweep-period";

const EMITTED = 3;
const SWEEPERS = 2;
const BROADCAST_INSTANCES = 2;
/** Long enough for every message to pass its age and for two sweeps to run after that. */
const AGE_PASSED_AND_SWEPT_MS =
	MIN_RETENTION_AGE_MS + 2 * LONGEST_SWEEP_PERIOD_MS;

export const exactGapCountCases = {
	"counts each message the sweep removed before a subscription confirmed it, by whether the subscription had received it":
		async (fixture: ContractFixture) => {
			const gate = fixture.holds.gate();
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			app.topic(fixture.topic, {
				retention: SHORTEST_WINDOW,
			});
			app.on(
				{ topic: fixture.topic, subscription: "prompt" },
				fixture.handler(),
			);
			const held = fixture.handler(() => gate.passed);
			app.on({ topic: fixture.topic, subscription: "held" }, held, {
				slots: 1,
			});
			await app.start();
			await emitNumbered(app, fixture.topic, EMITTED);
			await fixture.until(
				"the held subscription receives the first event",
				() => held.events.items.length === 1,
			);
			const lateProbe = new FakeProbe();
			await declareLateReader(fixture, { probe: lateProbe });

			await fixture.poll(
				"the sweep counts what it removed",
				() => gapTotalsOf(app, "late").neverDelivered.count > 0,
				{ afterMs: AGE_PASSED_AND_SWEPT_MS },
			);
			gate.open();
			await fixture.poll("the held subscription settles its delivery", () =>
				probe.handledCalls.some(({ sub }) => sub.subscription === "held"),
			);

			const probes = [probe, lateProbe];
			const expected = {
				prompt: { neverDelivered: NO_GAP, removedWhilePending: NO_GAP },
				held: {
					neverDelivered: { count: EMITTED - 1, bound: fixture.gapCountBound },
					removedWhilePending: { count: 1, bound: fixture.gapCountBound },
				},
				late: {
					neverDelivered: { count: EMITTED, bound: fixture.gapCountBound },
					removedWhilePending: NO_GAP,
				},
			};

			assertClaim({
				claim:
					"a subscription's gaps count each removed message it had yet to receive as never delivered and each it held as removed while pending, each count under the broker's bound, the probes' gap events add up to the same counts, and the held delivery still settles",
				actual: {
					totals: {
						prompt: gapTotalsOf(app, "prompt"),
						held: gapTotalsOf(app, "held"),
						late: gapTotalsOf(app, "late"),
					},
					reported: {
						prompt: reportedGapTotals(probes, "prompt"),
						held: reportedGapTotals(probes, "held"),
						late: reportedGapTotals(probes, "late"),
					},
					settlementFailures: probe.ackFailedCalls.length,
				},
				expected: {
					totals: expected,
					reported: expected,
					settlementFailures: 0,
				},
			});
		},

	"counts what the sweep removed before each broadcast instance confirmed it into the subscription's totals":
		async (fixture: ContractFixture) => {
			const gate = fixture.holds.gate();
			const instances = await Promise.all(
				Array.from({ length: BROADCAST_INSTANCES }, () =>
					holdingBroadcastInstance(fixture, gate),
				),
			);
			await emitNumbered(instances[0].app, fixture.topic, EMITTED);
			await fixture.until("each instance receives the first event", () =>
				instances.every(({ held }) => held.events.items.length === 1),
			);

			await fixture.poll(
				"the sweep counts what it removed",
				() =>
					gapTotalsOf(instances[0].app, "refresh-cache").neverDelivered.count >
					0,
				{ afterMs: AGE_PASSED_AND_SWEPT_MS },
			);
			gate.open();

			const expected = {
				neverDelivered: {
					count: BROADCAST_INSTANCES * (EMITTED - 1),
					bound: fixture.gapCountBound,
				},
				removedWhilePending: {
					count: BROADCAST_INSTANCES,
					bound: fixture.gapCountBound,
				},
			};

			assertClaim({
				claim:
					"the subscription's one set of totals counts what each broadcast instance had yet to receive and what each held, and the probes' gap events add up to the same counts",
				actual: {
					entries: instances[0].app
						.status()
						.gaps.filter(({ subscription }) => subscription === "refresh-cache")
						.length,
					totals: gapTotalsOf(instances[0].app, "refresh-cache"),
					reported: reportedGapTotals(
						instances.map(({ probe }) => probe),
						"refresh-cache",
					),
				},
				expected: { entries: 1, totals: expected, reported: expected },
			});
		},

	"leaves the gap totals of a topic two instances sweep at once equal to what the sweeps removed":
		async (fixture: ContractFixture) => {
			const rendezvous = fixture.holds.sweepRendezvous(SWEEPERS);
			const probes = Array.from({ length: SWEEPERS }, () => new FakeProbe());
			const sweepers = probes.map((probe) =>
				fixture.instance({ probe, sweeps: rendezvous }),
			);
			await Promise.all(
				sweepers.map((app) => {
					app.topic(fixture.topic, { retention: SHORTEST_WINDOW });
					return app.start();
				}),
			);
			await emitNumbered(sweepers[0], fixture.topic, EMITTED);
			await declareLateReader(fixture);

			await fixture.poll(
				"a sweep counts what it removed",
				() => gapTotalsOf(sweepers[0], "late").neverDelivered.count > 0,
				{ afterMs: AGE_PASSED_AND_SWEPT_MS },
			);
			const counting = rendezvous.rounds;
			await fixture.until(
				"both instances sweep again and read the totals that sweep leaves",
				() => rendezvous.finished.items.some((round) => round > counting + 1),
				{ afterMs: 2 * LONGEST_SWEEP_PERIOD_MS },
			);

			const removed = {
				neverDelivered: { count: EMITTED, bound: fixture.gapCountBound },
				removedWhilePending: NO_GAP,
			};

			assertClaim({
				claim:
					"two instances sweeping a topic at once leave each instance's totals and the gap events of both probes counting each removed message once",
				actual: {
					totals: sweepers.map((app) => gapTotalsOf(app, "late")),
					reported: reportedGapTotals(probes, "late"),
				},
				expected: {
					totals: sweepers.map(() => removed),
					reported: removed,
				},
			});
		},
};
