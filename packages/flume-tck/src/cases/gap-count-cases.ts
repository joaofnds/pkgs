import { Flume, MIN_RETENTION_AGE_MS, Retention } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";

const EMITTED = 3;
/** The longest period a sweep of a topic with the shortest age waits, a tenth of that age. */
const LONGEST_SWEEP_PERIOD_MS = MIN_RETENTION_AGE_MS / 10;
/** Long enough for every message to pass its age and for two sweeps to run after that. */
const AGE_PASSED_AND_SWEPT_MS =
	MIN_RETENTION_AGE_MS + 2 * LONGEST_SWEEP_PERIOD_MS;

interface Totals {
	readonly neverDelivered: number;
	readonly removedWhilePending: number;
}

function totalsOf(app: Flume, subscription: string): Totals {
	const gaps = app
		.status()
		.gaps.find((gap) => gap.subscription === subscription);

	return {
		neverDelivered: gaps?.neverDelivered ?? 0,
		removedWhilePending: gaps?.removedWhilePending ?? 0,
	};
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
			const late = fixture.instance();
			late.on(fixture.topic, "late", fixture.handler(), { from: "retained" });
			await late.declare();

			await fixture.poll(
				"the sweep counts what it removed",
				() => totalsOf(app, "late").neverDelivered > 0,
				{ afterMs: AGE_PASSED_AND_SWEPT_MS },
			);
			gate.open();
			await fixture.poll("the held subscription settles its delivery", () =>
				probe.processedCalls.some(({ sub }) => sub.name === "held"),
			);

			assertClaim({
				claim:
					"a subscription's gaps count each removed message it had yet to receive as never delivered and each it held as removed while pending, and the held delivery still settles",
				actual: {
					prompt: totalsOf(app, "prompt"),
					held: totalsOf(app, "held"),
					late: totalsOf(app, "late"),
					settlementFailures: probe.settlementFailedCalls.length,
				},
				expected: {
					prompt: { neverDelivered: 0, removedWhilePending: 0 },
					held: { neverDelivered: EMITTED - 1, removedWhilePending: 1 },
					late: { neverDelivered: EMITTED, removedWhilePending: 0 },
					settlementFailures: 0,
				},
			});
		},
};
