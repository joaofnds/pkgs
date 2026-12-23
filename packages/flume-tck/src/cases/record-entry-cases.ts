import { MIN_RETENTION_AGE_MS } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { endsOnlyTheSubscriptionOf } from "../case-templates/ends-only-the-subscription-of";
import { refusesParkingCallsOnASubscriptionWhoseEntry } from "../case-templates/refuses-parking-calls-on-a-subscription-whose-entry";
import { rejectsAnEmitToATopicWhoseEntry } from "../case-templates/rejects-an-emit-to-a-topic-whose-entry";
import { ContractFixture } from "../contract-fixture";
import { ending } from "../readings/ending";
import { declared } from "../setups/declared";
import { emitNumbered } from "../setups/emit-numbered";
import { SHORTEST_WINDOW } from "../shortest-retention";
import { LONGEST_SWEEP_PERIOD_MS } from "../sweep-period";

const OUTSIDE_ATTEMPTS_BOUND = 21;
const OUTSIDE_RETENTION_BOUND_MS = 1;
const UNSUPPORTED_VERSION = 2;
const EMITTED = 3;

export const recordEntryCases = {
	"ends only the subscription whose stored entry lacks a field as an invalid record":
		endsOnlyTheSubscriptionOf({ without: "declaredAt" }, "invalid-record"),

	"ends only the subscription whose stored entry holds a field of the wrong type as an invalid record":
		endsOnlyTheSubscriptionOf({ fields: { owner: 7 } }, "invalid-record"),

	"ends only the subscription whose stored entry holds a setting outside its bound as an invalid record":
		endsOnlyTheSubscriptionOf(
			{ settings: { maxAttempts: OUTSIDE_ATTEMPTS_BOUND } },
			"invalid-record",
		),

	"ends only the subscription whose stored entry is of a version it does not support as unsupported":
		endsOnlyTheSubscriptionOf(
			{ fields: { version: UNSUPPORTED_VERSION } },
			"unsupported-record-version",
		),

	"ends the subscriptions of a topic whose stored entry is invalid and starts those of another topic":
		async (fixture: ContractFixture) => {
			const other = `${fixture.topic}.other`;
			await declared(fixture, { subscriptions: ["charge"] });
			await declared(fixture, { topic: other, subscriptions: ["audit"] });
			await fixture.records.rewriteTopic({
				settings: { maxAgeMs: OUTSIDE_RETENTION_BOUND_MS },
			});
			const app = fixture.instance();
			app.topic(fixture.topic);
			app.topic(other);
			const charge = app.on(
				{ topic: fixture.topic, subscription: "charge" },
				fixture.handler(),
			);
			const audit = app.on(
				{ topic: other, subscription: "audit" },
				fixture.handler(),
			);

			await app.start();

			await fixture.poll(
				"both subscriptions leave starting",
				() =>
					charge.state.status !== "starting" &&
					audit.state.status !== "starting",
			);

			assertClaim({
				claim:
					"the subscription on the topic with the invalid entry ends as an invalid record, and the other topic's runs",
				actual: [ending(charge.state), ending(audit.state)],
				expected: [{ reason: "invalid-record" }, "running"],
			});
		},

	"sweeps nothing of a topic whose stored entry turns invalid while it runs, and sweeps every other topic":
		async (fixture: ContractFixture) => {
			const other = `${fixture.topic}.other`;
			const turns = fixture.holds.sweepTurns();
			const app = fixture.instance({ turns });
			app.topic(fixture.topic, { retention: SHORTEST_WINDOW });
			app.topic(other, { retention: SHORTEST_WINDOW });
			await app.start();
			await emitNumbered(app, fixture.topic, EMITTED);
			await emitNumbered(app, other, EMITTED);

			await fixture.records.rewriteTopic({
				settings: { maxAgeMs: OUTSIDE_RETENTION_BOUND_MS },
			});
			await fixture.resources.topicLengthReaching(0, {
				topic: other,
				afterMs: MIN_RETENTION_AGE_MS + LONGEST_SWEEP_PERIOD_MS,
			});
			const endedBefore = turns.of(fixture.topic);
			await fixture.until(
				"two more sweeps of the topic whose entry turned invalid end",
				() => turns.of(fixture.topic) >= endedBefore + 2,
				{ afterMs: 2 * LONGEST_SWEEP_PERIOD_MS },
			);

			assertClaim({
				claim:
					"the topic whose entry turned invalid keeps every message past its age, while the other topic is swept",
				actual: await fixture.resources.topicLength(),
				expected: EMITTED,
			});
		},

	"rejects an emit to a topic whose stored entry holds a setting outside its bound as an invalid record":
		rejectsAnEmitToATopicWhoseEntry(
			{ settings: { maxAgeMs: OUTSIDE_RETENTION_BOUND_MS } },
			"invalid-record",
		),

	"rejects an emit to a topic whose stored entry is of a version it does not support as unsupported":
		rejectsAnEmitToATopicWhoseEntry(
			{ fields: { version: UNSUPPORTED_VERSION } },
			"unsupported-record-version",
		),

	"refuses to list or redrive the parked messages of a subscription whose stored entry holds a setting outside its bound as an invalid record":
		refusesParkingCallsOnASubscriptionWhoseEntry(
			{ settings: { maxAttempts: OUTSIDE_ATTEMPTS_BOUND } },
			"invalid-record",
		),

	"refuses to list or redrive the parked messages of a subscription whose stored entry is of a version it does not support as unsupported":
		refusesParkingCallsOnASubscriptionWhoseEntry(
			{ fields: { version: UNSUPPORTED_VERSION } },
			"unsupported-record-version",
		),

	"leaves each stored entry it cannot act on as it was stored": async (
		fixture: ContractFixture,
	) => {
		await declared(fixture, { subscriptions: ["charge"] });
		await fixture.records.rewriteTopic({
			fields: { version: UNSUPPORTED_VERSION },
		});
		await fixture.records.rewriteSubscription("charge", {
			settings: { maxAttempts: OUTSIDE_ATTEMPTS_BOUND },
		});
		const stored = await fixture.records.storedText("charge");
		const app = fixture.instance();
		app.topic(fixture.topic);
		const charge = app.on(
			{ topic: fixture.topic, subscription: "charge" },
			fixture.handler(),
		);

		await app.start();

		await fixture.poll(
			"the subscription leaves starting",
			() => charge.state.status !== "starting",
		);

		assertClaim({
			claim: "the start leaves both entries as the other writer stored them",
			actual: await fixture.records.storedText("charge"),
			expected: stored,
		});
	},

	"reads a stored entry holding fields it does not know as the entry it extends":
		async (fixture: ContractFixture) => {
			await declared(fixture, { subscriptions: ["charge"] });
			await fixture.records.rewriteTopic({
				fields: { origin: "a later release" },
			});
			await fixture.records.rewriteSubscription("charge", {
				settings: { priority: "high" },
			});
			const app = fixture.instance();
			app.topic(fixture.topic);
			const charge = app.on(
				{ topic: fixture.topic, subscription: "charge" },
				fixture.handler(),
			);

			await app.start();

			await fixture.poll(
				"the subscription leaves starting",
				() => charge.state.status !== "starting",
			);

			assertClaim({
				claim: "the subscription runs and the start reports no drift",
				actual: { charge: ending(charge.state), drift: app.status().drift },
				expected: { charge: "running", drift: [] },
			});
		},
};
