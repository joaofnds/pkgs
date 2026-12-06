import {
	CountBound,
	DeliveryMode,
	Flume,
	GapObservation,
	MIN_RETENTION_AGE_MS,
	Retention,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { LONGEST_SWEEP_PERIOD_MS } from "../sweep-period";

const EMITTED = 3;
const SWEEPERS = 2;
const BROADCAST_INSTANCES = 2;
/** Long enough for every message to pass its age and for two sweeps to run after that. */
const AGE_PASSED_AND_SWEPT_MS =
	MIN_RETENTION_AGE_MS + 2 * LONGEST_SWEEP_PERIOD_MS;

interface Counted {
	readonly count: number;
	readonly bound: string;
}

interface Totals {
	readonly neverDelivered: Counted;
	readonly removedWhilePending: Counted;
}

const NONE: Counted = { count: 0, bound: "exact" };

function totalsOf(app: Flume, subscription: string): Totals {
	const gaps = app
		.status()
		.gaps.find((gap) => gap.subscription === subscription);

	return {
		neverDelivered: gaps?.neverDelivered ?? NONE,
		removedWhilePending: gaps?.removedWhilePending ?? NONE,
	};
}

/** What the probes' gap events add up to for the subscription, as `status()` would total them. */
function reportedOf(
	probes: readonly FakeProbe[],
	subscription: string,
): Totals {
	const gaps = probes
		.flatMap((probe) => probe.gapCalls)
		.filter((gap) => gap.subscription === subscription);

	return {
		neverDelivered: summed(
			gaps.filter(({ cause }) => cause === "never-delivered"),
		),
		removedWhilePending: summed(
			gaps.filter(({ cause }) => cause === "removed-while-pending"),
		),
	};
}

function summed(gaps: readonly GapObservation[]): Counted {
	return {
		count: gaps.reduce((sum, { count }) => sum + count, 0),
		bound: gaps.some(({ bound }) => bound === "atMost") ? "atMost" : "exact",
	};
}

function counted(count: number, bound: CountBound): Counted {
	return { count, bound };
}

export const exactGapCountCases = {
	"counts each message the sweep removed before a subscription confirmed it, by whether the subscription had received it":
		async (fixture: ContractFixture) => {
			const gate = fixture.gate();
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			app.topic(fixture.topic, {
				retention: Retention.window({ maxAgeMs: MIN_RETENTION_AGE_MS }),
			});
			app.on(fixture.topic, "prompt", fixture.handler());
			const held = fixture.handler(() => gate.passed);
			app.on(fixture.topic, "held", held, { slots: 1 });
			await app.start();
			for (let event = 1; event <= EMITTED; event += 1)
				await app.emit(fixture.topic, event);
			await fixture.until(
				"the held subscription receives the first event",
				() => held.events.items.length === 1,
			);
			const lateProbe = new FakeProbe();
			const late = fixture.instance({ probe: lateProbe });
			late.on(fixture.topic, "late", fixture.handler(), { from: "retained" });
			await late.declare();

			await fixture.poll(
				"the sweep counts what it removed",
				() => totalsOf(app, "late").neverDelivered.count > 0,
				{ afterMs: AGE_PASSED_AND_SWEPT_MS },
			);
			gate.open();
			await fixture.poll("the held subscription settles its delivery", () =>
				probe.processedCalls.some(({ sub }) => sub.name === "held"),
			);

			const probes = [probe, lateProbe];
			const expected = {
				prompt: { neverDelivered: NONE, removedWhilePending: NONE },
				held: {
					neverDelivered: counted(EMITTED - 1, fixture.gapCountBound),
					removedWhilePending: counted(1, fixture.gapCountBound),
				},
				late: {
					neverDelivered: counted(EMITTED, fixture.gapCountBound),
					removedWhilePending: NONE,
				},
			};
			assertClaim({
				claim:
					"a subscription's gaps count each removed message it had yet to receive as never delivered and each it held as removed while pending, each count under the broker's bound, the probes' gap events add up to the same counts, and the held delivery still settles",
				actual: {
					totals: {
						prompt: totalsOf(app, "prompt"),
						held: totalsOf(app, "held"),
						late: totalsOf(app, "late"),
					},
					reported: {
						prompt: reportedOf(probes, "prompt"),
						held: reportedOf(probes, "held"),
						late: reportedOf(probes, "late"),
					},
					settlementFailures: probe.settlementFailedCalls.length,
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
			const gate = fixture.gate();
			const instances = Array.from({ length: BROADCAST_INSTANCES }, () => {
				const probe = new FakeProbe();
				const app = fixture.instance({ probe });
				app.topic(fixture.topic, {
					retention: Retention.window({ maxAgeMs: MIN_RETENTION_AGE_MS }),
				});
				const held = fixture.handler(() => gate.passed);
				app.on(fixture.topic, "refresh-cache", held, {
					delivery: DeliveryMode.Broadcast,
					slots: 1,
				});
				return { app, probe, held };
			});
			await Promise.all(instances.map(({ app }) => app.start()));
			for (let event = 1; event <= EMITTED; event += 1)
				await instances[0].app.emit(fixture.topic, event);
			await fixture.until("each instance receives the first event", () =>
				instances.every(({ held }) => held.events.items.length === 1),
			);

			await fixture.poll(
				"the sweep counts what it removed",
				() =>
					totalsOf(instances[0].app, "refresh-cache").neverDelivered.count > 0,
				{ afterMs: AGE_PASSED_AND_SWEPT_MS },
			);
			gate.open();

			const expected = {
				neverDelivered: counted(
					BROADCAST_INSTANCES * (EMITTED - 1),
					fixture.gapCountBound,
				),
				removedWhilePending: counted(
					BROADCAST_INSTANCES,
					fixture.gapCountBound,
				),
			};
			assertClaim({
				claim:
					"the subscription's one set of totals counts what each broadcast instance had yet to receive and what each held, and the probes' gap events add up to the same counts",
				actual: {
					entries: instances[0].app
						.status()
						.gaps.filter(({ subscription }) => subscription === "refresh-cache")
						.length,
					totals: totalsOf(instances[0].app, "refresh-cache"),
					reported: reportedOf(
						instances.map(({ probe }) => probe),
						"refresh-cache",
					),
				},
				expected: { entries: 1, totals: expected, reported: expected },
			});
		},
	"leaves the gap totals of a topic two instances sweep at once equal to what the sweeps removed":
		async (fixture: ContractFixture) => {
			const rendezvous = fixture.sweepRendezvous(SWEEPERS);
			const probes = Array.from({ length: SWEEPERS }, () => new FakeProbe());
			const sweepers = probes.map((probe) =>
				fixture.instance({ probe, sweeps: rendezvous }),
			);
			for (const app of sweepers)
				app.topic(fixture.topic, {
					retention: Retention.window({ maxAgeMs: MIN_RETENTION_AGE_MS }),
				});
			await Promise.all(sweepers.map((app) => app.start()));
			for (let event = 1; event <= EMITTED; event += 1)
				await sweepers[0].emit(fixture.topic, event);
			const late = fixture.instance();
			late.on(fixture.topic, "late", fixture.handler(), { from: "retained" });
			await late.declare();

			await fixture.poll(
				"a sweep counts what it removed",
				() => totalsOf(sweepers[0], "late").neverDelivered.count > 0,
				{ afterMs: AGE_PASSED_AND_SWEPT_MS },
			);
			const counting = rendezvous.rounds;
			await fixture.until(
				"both instances sweep again and read the totals that sweep leaves",
				() => rendezvous.finished.items.some((round) => round > counting + 1),
				{ afterMs: 2 * LONGEST_SWEEP_PERIOD_MS },
			);

			const removed = {
				neverDelivered: counted(EMITTED, fixture.gapCountBound),
				removedWhilePending: NONE,
			};
			assertClaim({
				claim:
					"two instances sweeping a topic at once leave each instance's totals and the gap events of both probes counting each removed message once",
				actual: {
					totals: sweepers.map((app) => totalsOf(app, "late")),
					reported: reportedOf(probes, "late"),
				},
				expected: {
					totals: sweepers.map(() => removed),
					reported: removed,
				},
			});
		},
};
