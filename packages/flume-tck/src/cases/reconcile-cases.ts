import {
	DeclarationIncompleteError,
	DeliveryMode,
	Retention,
	RetryPolicy,
	TopologyMismatchError,
} from "@joaofnds/flume";
import {
	DEFAULT_DEDUPLICATION_WINDOW_MS,
	DEFAULT_PARKING_AGE_MS,
	FakeClock,
} from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { DECLARATION_REREAD_PERIOD_MS } from "../declaration-reread-period";
import { settingsOf } from "../record-entry";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const RACING_WRITERS = 8;
const HOURLY_UNTIL_ACKNOWLEDGED = {
	strategy: "untilAcknowledged",
	maxAgeMs: HOUR_MS,
	deduplicationWindowMs: DEFAULT_DEDUPLICATION_WINDOW_MS,
};

function outcomeOf(declared: Promise<void>): Promise<unknown> {
	return declared.then(
		() => "resolved",
		(error: unknown) =>
			error instanceof TopologyMismatchError
				? { refused: error.name, field: error.field }
				: error,
	);
}

export const reconcileCases = {
	"writes an owned topic's reconciled settings to its entry, keeping its owner and first declaration time":
		async (fixture: ContractFixture) => {
			const earlier = fixture.instance();
			earlier.topic(fixture.topic, {
				retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
			});
			await earlier.declare();
			const first = await fixture.topicEntry();
			const later = fixture.instance();
			later.topic(fixture.topic, {
				retention: Retention.untilAcknowledged({ maxAgeMs: DAY_MS }),
			});

			await later.declare({ reconcile: true });

			assertClaim({
				claim:
					"the reconciled entry holds the declared settings with the owner, first-declared time and state it had",
				actual: await fixture.topicEntry(),
				expected: {
					...first,
					settings: {
						strategy: "untilAcknowledged",
						maxAgeMs: DAY_MS,
						deduplicationWindowMs: DEFAULT_DEDUPLICATION_WINDOW_MS,
					},
				},
			});
		},

	"refuses a reconciled strategy change with a topology mismatch, leaving the entry as it was":
		async (fixture: ContractFixture) => {
			const earlier = fixture.instance();
			earlier.topic(fixture.topic, {
				retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
			});
			await earlier.declare();
			const later = fixture.instance();
			later.topic(fixture.topic, {
				retention: Retention.window({ maxAgeMs: HOUR_MS }),
			});

			const outcome = await outcomeOf(later.declare({ reconcile: true }));

			assertClaim({
				claim:
					"the reconcile is refused naming the strategy, and the entry keeps the strategy it recorded",
				actual: { outcome, settings: settingsOf(await fixture.topicRecord()) },
				expected: {
					outcome: { refused: "TopologyMismatchError", field: "strategy" },
					settings: HOURLY_UNTIL_ACKNOWLEDGED,
				},
			});
		},

	"leaves a topic another namespace owns as it is on reconcile and reports its drift":
		async (fixture: ContractFixture) => {
			const owner = fixture.instance({ namespace: "owner" });
			owner.topic(fixture.topic, {
				retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
			});
			await owner.declare();
			const other = fixture.instance();
			other.topic(fixture.topic, {
				retention: Retention.untilAcknowledged({ maxAgeMs: DAY_MS }),
			});

			await other.declare({ reconcile: true });

			assertClaim({
				claim:
					"the entry keeps its owner's settings, and the reconcile reports each setting it holds differently as drift",
				actual: {
					settings: settingsOf(await fixture.topicRecord()),
					drift: other.status().drift,
				},
				expected: {
					settings: HOURLY_UNTIL_ACKNOWLEDGED,
					drift: [
						{
							topic: fixture.topic,
							field: "maxAgeMs",
							declared: DAY_MS,
							actual: HOUR_MS,
						},
					],
				},
			});
		},

	"writes a subscription's reconciled maximum attempts to its entry, keeping its first declaration time":
		async (fixture: ContractFixture) => {
			const earlier = fixture.instance();
			earlier.topic(fixture.topic);
			earlier.on(fixture.topic, "charge", fixture.handler());
			await earlier.declare();
			const [, first] = await fixture.entries("charge");
			const later = fixture.instance();
			later.topic(fixture.topic);
			later.on(fixture.topic, "charge", fixture.handler(), {
				retry: new RetryPolicy({ maxAttempts: 8 }),
			});

			await later.declare({ reconcile: true });

			const [, reconciled] = await fixture.entries("charge");

			assertClaim({
				claim:
					"the reconciled subscription entry holds the declared maximum attempts with the first-declared time and state it had",
				actual: reconciled,
				expected: {
					...first,
					settings: {
						delivery: "competing",
						leaseMs: 30_000,
						maxAttempts: 8,
						parkingAgeMs: DEFAULT_PARKING_AGE_MS,
					},
				},
			});
		},

	"brings a running instance's drift in line with a reconcile within one re-read period":
		async (fixture: ContractFixture) => {
			const earlier = fixture.instance();
			earlier.topic(fixture.topic);
			earlier.on(fixture.topic, "charge", fixture.handler(), {
				retry: new RetryPolicy({ maxAttempts: 3 }),
			});
			await earlier.declare();
			const clock = new FakeClock();
			const running = fixture.instance({ clock });
			running.topic(fixture.topic);
			running.on(fixture.topic, "charge", fixture.handler(), {
				retry: new RetryPolicy({ maxAttempts: 7 }),
			});
			await running.start();
			const before = running.status().drift.map(({ field }) => field);
			const reconciling = fixture.instance();
			reconciling.topic(fixture.topic);
			reconciling.on(fixture.topic, "charge", fixture.handler(), {
				retry: new RetryPolicy({ maxAttempts: 7 }),
			});
			await reconciling.declare({ reconcile: true });

			clock.advance(DECLARATION_REREAD_PERIOD_MS);
			await fixture.poll(
				"the running instance reports no drift once it re-reads the reconciled entry",
				() => running.status().drift.length === 0,
			);

			assertClaim({
				claim:
					"the running instance reports the record's maximum attempts as drift until the reconcile, and none after one re-read period",
				actual: { before, after: running.status().drift },
				expected: { before: ["maxAttempts"], after: [] },
			});
		},

	"ends a retired topic and its retired subscription on reconcile, leaving their tombstones and creating no stream":
		async (fixture: ContractFixture) => {
			const earlier = fixture.instance();
			earlier.topic(fixture.topic);
			earlier.on(fixture.topic, "charge", fixture.handler());
			await earlier.declare();
			await earlier.retire([
				{ topic: fixture.topic, subscription: "charge" },
				{ topic: fixture.topic },
			]);
			const tombstones = await fixture.entries("charge");
			const later = fixture.instance();
			later.topic(fixture.topic, {
				retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
			});
			later.on(fixture.topic, "charge", fixture.handler(), {
				retry: new RetryPolicy({ maxAttempts: 8 }),
			});

			const outcome = await later.declare({ reconcile: true }).then(
				() => "resolved",
				(error: unknown) =>
					error instanceof DeclarationIncompleteError ? error.targets : error,
			);

			assertClaim({
				claim:
					"the reconcile names the topic and the subscription retired, leaves both tombstones as they were, and creates no stream",
				actual: {
					outcome,
					entries: await fixture.entries("charge"),
					stream: await fixture.topicPresent(),
				},
				expected: {
					outcome: [
						{ topic: fixture.topic, reason: "retired" },
						{ topic: fixture.topic, subscription: "charge", reason: "retired" },
					],
					entries: tombstones,
					stream: false,
				},
			});
		},

	"names a topic whose stream was deleted outside flume as lost on reconcile, with its subscription, and reconciles the other topics":
		async (fixture: ContractFixture) => {
			const kept = `${fixture.topic}.kept`;
			const retention = Retention.untilAcknowledged({ maxAgeMs: HOUR_MS });
			const earlier = fixture.instance();
			earlier.topic(fixture.topic);
			earlier.on(fixture.topic, "charge", fixture.handler());
			earlier.topic(kept);
			await earlier.declare();
			await fixture.deleteTopic();
			const recorded = await fixture.entries("charge");
			const later = fixture.instance();
			later.topic(fixture.topic, { retention });
			later.on(fixture.topic, "charge", fixture.handler(), {
				retry: new RetryPolicy({ maxAttempts: 8 }),
			});
			later.topic(kept, { retention });

			const outcome = await later.declare({ reconcile: true }).then(
				() => "resolved",
				(error: unknown) =>
					error instanceof DeclarationIncompleteError ? error.targets : error,
			);

			const reading = fixture.instance();
			reading.topic(kept, { retention });
			await reading.start();

			assertClaim({
				claim:
					"the reconcile names the topic and the subscription lost, leaves both their entries as they were, and brings the other topic in line",
				actual: {
					outcome,
					entries: await fixture.entries("charge"),
					keptDrift: reading.status().drift,
				},
				expected: {
					outcome: [
						{ topic: fixture.topic, reason: "lost" },
						{ topic: fixture.topic, subscription: "charge", reason: "lost" },
					],
					entries: recorded,
					keptDrift: [],
				},
			});
		},

	"refuses a reconciled delivery change with a topology mismatch, leaving the entry as it was":
		async (fixture: ContractFixture) => {
			const earlier = fixture.instance();
			earlier.topic(fixture.topic);
			earlier.on(fixture.topic, "charge", fixture.handler());
			await earlier.declare();
			const later = fixture.instance();
			later.topic(fixture.topic);
			later.on(fixture.topic, "charge", fixture.handler(), {
				delivery: DeliveryMode.Broadcast,
			});

			const outcome = await outcomeOf(later.declare({ reconcile: true }));

			const [, entry] = await fixture.entries("charge");

			assertClaim({
				claim:
					"the reconcile is refused naming the delivery, and the subscription entry keeps the delivery it recorded",
				actual: { outcome, settings: settingsOf(entry) },
				expected: {
					outcome: { refused: "TopologyMismatchError", field: "delivery" },
					settings: {
						delivery: "competing",
						leaseMs: 30_000,
						maxAttempts: 5,
						parkingAgeMs: DEFAULT_PARKING_AGE_MS,
					},
				},
			});
		},

	"recreates a lost position empty and keeps a present one with what it holds":
		async (fixture: ContractFixture) => {
			const earlier = fixture.instance();
			earlier.topic(fixture.topic);
			earlier.on(fixture.topic, "charge", fixture.handler());
			earlier.on(fixture.topic, "refund", fixture.handler());
			await earlier.start();
			await earlier.stop();
			const emitter = fixture.instance();
			emitter.topic(fixture.topic);
			await emitter.start();
			await emitter.emit(fixture.topic, "held", { id: "held-1" });
			await fixture.deletePosition("charge");
			const recreating = fixture.instance();
			recreating.topic(fixture.topic);
			recreating.on(fixture.topic, "charge", fixture.handler());
			recreating.on(fixture.topic, "refund", fixture.handler());

			await recreating.declare({
				recreate: [
					{ topic: fixture.topic, subscription: "charge" },
					{ topic: fixture.topic, subscription: "refund" },
				],
			});

			const later = fixture.instance();
			later.topic(fixture.topic);
			const charge = fixture.handler();
			const refund = fixture.handler();
			later.on(fixture.topic, "charge", charge);
			later.on(fixture.topic, "refund", refund);
			await later.start();
			await emitter.emit(fixture.topic, "fresh", { id: "fresh-1" });
			await fixture.until(
				"both subscriptions handle the event emitted after the recreate",
				() => charge.events.items.length > 0 && refund.events.items.length > 1,
			);

			assertClaim({
				claim:
					"the recreated subscription handles only the event emitted after it, and the kept one also handles the event it held",
				actual: {
					charge: charge.events.items.map((event) => event.id),
					refund: refund.events.items.map((event) => event.id).sort(),
				},
				expected: { charge: ["fresh-1"], refund: ["fresh-1", "held-1"] },
			});
		},

	"lets one of several writers holding the same read replace an entry": async (
		fixture: ContractFixture,
	) => {
		const app = fixture.instance();
		app.topic(fixture.topic);
		await app.declare();

		const replaced =
			await fixture.replaceTopicEntryConcurrently(RACING_WRITERS);

		assertClaim({
			claim: "exactly one of the writers that read the same entry replaces it",
			actual: replaced,
			expected: 1,
		});
	},
};
