import { FakeProbe } from "@joaofnds/flume/testing";

import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { NO_GAP } from "../readings/delivery-gaps";
import { deliveryGapsOf } from "../readings/delivery-gaps-of";
import { removedCount } from "../readings/removed-count";
import { reportedDeliveryGaps } from "../readings/reported-delivery-gaps";
import { declareLateReader } from "../setups/declare-late-reader";
import { emitNumbered } from "../setups/emit-numbered";
import { holdingBroadcastInstance } from "../setups/holding-broadcast-instance";
import { sweptWhileHeld } from "../setups/swept-while-held";
import { SHORTEST_WINDOW } from "../shortest-retention";
import {
	AGE_PASSED_AND_SWEPT_MS,
	SHORTEST_WINDOW_SWEEP_PERIOD_MS,
} from "../sweep-period";

const EMITTED = 3;
const SWEEPERS = 2;
const BROADCAST_INSTANCES = 2;
export const gapCountCases = {
	"counts each message the sweep removed before a subscription confirmed it, by whether the subscription had received it":
		async (fixture: ContractFixture) => {
			const { app, probes } = await sweptWhileHeld(fixture, EMITTED);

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
					"a subscription's gaps count each removed message it had yet to receive as never delivered and each it held as removed while pending, each count under the broker's bound, and the probes' gap events add up to the same counts",
				actual: {
					totals: {
						prompt: deliveryGapsOf(app, "prompt"),
						held: deliveryGapsOf(app, "held"),
						late: deliveryGapsOf(app, "late"),
					},
					reported: {
						prompt: reportedDeliveryGaps(probes, "prompt"),
						held: reportedDeliveryGaps(probes, "held"),
						late: reportedDeliveryGaps(probes, "late"),
					},
				},
				expected: { totals: expected, reported: expected },
			});
		},

	"acknowledges a delivery whose message the sweep removed while its handler ran":
		async (fixture: ContractFixture) => {
			const { gate, probe } = await sweptWhileHeld(fixture, EMITTED);

			gate.open();
			await fixture.poll("the held subscription settles its delivery", () =>
				probe.handledCalls.some(({ sub }) => sub.subscription === "held"),
			);

			assertClaim({
				claim: "the acknowledgement of the removed message goes through",
				actual: probe.ackFailedCalls.map(({ error }) => error),
				expected: [],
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

			const probes = instances.map(({ probe }) => probe);
			await fixture.poll(
				"the sweeps count and report every message they removed",
				() =>
					[
						deliveryGapsOf(instances[0].app, "refresh-cache"),
						reportedDeliveryGaps(probes, "refresh-cache"),
					].every(
						(gaps) => removedCount(gaps) >= BROADCAST_INSTANCES * EMITTED,
					),
				{ afterMs: AGE_PASSED_AND_SWEPT_MS },
			);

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
					totals: deliveryGapsOf(instances[0].app, "refresh-cache"),
					reported: reportedDeliveryGaps(probes, "refresh-cache"),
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
				() => deliveryGapsOf(sweepers[0], "late").neverDelivered.count > 0,
				{ afterMs: AGE_PASSED_AND_SWEPT_MS },
			);
			const counting = rendezvous.rounds;
			await fixture.until(
				"both instances sweep again and read the totals that sweep leaves",
				() => rendezvous.finished.items.some((round) => round > counting + 1),
				{ afterMs: 2 * SHORTEST_WINDOW_SWEEP_PERIOD_MS },
			);

			const removed = {
				neverDelivered: { count: EMITTED, bound: fixture.gapCountBound },
				removedWhilePending: NO_GAP,
			};

			assertClaim({
				claim:
					"two instances sweeping a topic at once leave each instance's totals and the gap events of both probes counting each removed message once",
				actual: {
					totals: sweepers.map((app) => deliveryGapsOf(app, "late")),
					reported: reportedDeliveryGaps(probes, "late"),
				},
				expected: {
					totals: sweepers.map(() => removed),
					reported: removed,
				},
			});
		},
};
