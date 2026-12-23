import { FakeProbe } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { ending } from "../readings/ending";
import { outcomeOf } from "../readings/outcome-of";
import { stateOf } from "../readings/state-of";
import { unknownGapsOf } from "../readings/unknown-gaps-of";
import { declared } from "../setups/declared";
import { recreateCharge } from "../setups/recreate-charge";
import { retiredCharge } from "../setups/retired-charge";
import { startedProducer } from "../setups/started-producer";
import { sweeping } from "../setups/sweeping";
import { SHORTEST_WINDOW } from "../shortest-retention";
import { LONGEST_SWEEP_PERIOD_MS } from "../sweep-period";

export const retireCases = {
	"retires a subscription by writing its entry as a tombstone and deleting its position":
		async (fixture: ContractFixture) => {
			await declared(fixture, { subscriptions: ["charge"] });
			const [, first] = await fixture.records.topicAnd("charge");
			const retiring = fixture.instance();

			await retiring.retire([{ topic: fixture.topic, subscription: "charge" }]);

			const [, retired] = await fixture.records.topicAnd("charge");

			assertClaim({
				claim:
					"the entry keeps its settings, owner and first-declared time as a tombstone, and the position is gone",
				actual: {
					entry: retired,
					position: await fixture.resources.positionPresent("charge"),
				},
				expected: {
					entry: { ...first, state: "retired" },
					position: false,
				},
			});
		},

	"deletes the position of a subscription a crashed retire left tombstoned on a rerun":
		async (fixture: ContractFixture) => {
			await declared(fixture, { subscriptions: ["charge"] });
			await fixture.records.tombstoneSubscription("charge");
			const rerun = fixture.instance();

			await rerun.retire([{ topic: fixture.topic, subscription: "charge" }]);

			assertClaim({
				claim:
					"the rerun deletes the position the crashed retire left, and the entry stays a tombstone",
				actual: {
					state: stateOf((await fixture.records.topicAnd("charge"))[1]),
					position: await fixture.resources.positionPresent("charge"),
				},
				expected: {
					state: "retired",
					position: false,
				},
			});
		},

	"ends a retired subscription as retired on an instance that starts after the retire":
		async (fixture: ContractFixture) => {
			await declared(fixture, { subscriptions: ["charge"] });
			const retiring = fixture.instance();
			await retiring.retire([{ topic: fixture.topic, subscription: "charge" }]);
			const previous = fixture.instance();
			previous.topic(fixture.topic);
			const charge = previous.on(
				{ topic: fixture.topic, subscription: "charge" },
				fixture.handler(),
			);

			await previous.start();

			assertClaim({
				claim:
					"the instance that still registers the subscription ends it as retired at start",
				actual: ending(charge.state),
				expected: { reason: "retired" },
			});
		},

	"ends a subscription running on another instance as retired when it is retired":
		async (fixture: ContractFixture) => {
			const app = fixture.instance();
			app.topic(fixture.topic);
			const charge = app.on(
				{ topic: fixture.topic, subscription: "charge" },
				fixture.handler(),
			);
			await app.start();
			const retiring = fixture.instance();

			await retiring.retire([{ topic: fixture.topic, subscription: "charge" }]);
			await fixture.poll(
				"the running subscription ends once it is retired",
				() => charge.state.status === "terminal",
			);

			assertClaim({
				claim: "the running subscription ends as retired",
				actual: ending(charge.state),
				expected: { reason: "retired" },
			});
		},

	"reports no gap for a subscription retired while it runs, as it does for a sibling whose position is then deleted":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			app.topic(fixture.topic);
			const charge = app.on(
				{ topic: fixture.topic, subscription: "charge" },
				fixture.handler(),
			);
			app.on(
				{ topic: fixture.topic, subscription: "audit" },
				fixture.handler(),
			);
			await app.start();

			await fixture
				.instance()
				.retire([{ topic: fixture.topic, subscription: "charge" }]);
			await fixture.poll(
				"the retired subscription ends",
				() => charge.state.status === "terminal",
			);
			await fixture.resources.deletePosition("audit");
			await fixture.poll(
				"the sibling whose position was deleted reports its gap",
				() =>
					probe.gapCalls.some((gap) => gap.subscription === "audit") &&
					unknownGapsOf(app).length > 0,
			);

			assertClaim({
				claim:
					"the retired subscription ends as retired with no gap, and only the lost sibling reports one",
				actual: {
					charge: ending(charge.state),
					gaps: probe.gapCalls.map((gap) => gap.subscription),
					status: unknownGapsOf(app),
				},
				expected: {
					charge: { reason: "retired" },
					gaps: ["audit"],
					status: [{ subscription: "audit", count: 1 }],
				},
			});
		},

	"ends a subscription retired while its only slot is busy, between its reads, as retired":
		async (fixture: ContractFixture) => {
			const busy = fixture.holds.gate();
			const handler = fixture.handler(() => busy.passed);
			const app = fixture.instance();
			app.topic(fixture.topic);
			const charge = app.on(
				{ topic: fixture.topic, subscription: "charge" },
				handler,
				{ slots: 1 },
			);
			await app.start();
			await app.emit(fixture.topic, 1);
			await fixture.until(
				"the handler holds the only slot",
				() => handler.events.items.length === 1,
			);

			await fixture
				.instance()
				.retire([{ topic: fixture.topic, subscription: "charge" }]);
			busy.open();
			await fixture.poll(
				"the retired subscription ends",
				() => charge.state.status === "terminal",
			);

			assertClaim({
				claim:
					"the subscription retired between its reads ends as retired, never as a lost position",
				actual: ending(charge.state),
				expected: { reason: "retired" },
			});
		},

	"retires a topic whose subscriptions are all retired by writing its entry as a tombstone and deleting its stream":
		async (fixture: ContractFixture) => {
			await declared(fixture, { subscriptions: ["charge"] });
			const retiring = fixture.instance();

			await retiring.retire([
				{ topic: fixture.topic, subscription: "charge" },
				{ topic: fixture.topic },
			]);

			assertClaim({
				claim: "the topic entry is a tombstone and its stream is gone",
				actual: {
					state: stateOf(await fixture.records.topic()),
					stream: await fixture.resources.topicPresent(),
				},
				expected: { state: "retired", stream: false },
			});
		},

	"deletes the stream of a topic a crashed retire left tombstoned on a rerun":
		async (fixture: ContractFixture) => {
			await declared(fixture);
			await fixture.records.tombstoneTopic();
			const rerun = fixture.instance();

			await rerun.retire([{ topic: fixture.topic }]);

			assertClaim({
				claim:
					"the rerun deletes the stream the crashed retire left, and the entry stays a tombstone",
				actual: {
					state: stateOf(await fixture.records.topic()),
					stream: await fixture.resources.topicPresent(),
				},
				expected: { state: "retired", stream: false },
			});
		},

	"refuses to retire a topic with an active subscription, leaving the topic as it was":
		async (fixture: ContractFixture) => {
			await declared(fixture, { subscriptions: ["charge"] });
			const retiring = fixture.instance();

			const outcome = await outcomeOf(
				retiring.retire([{ topic: fixture.topic }]),
			);

			assertClaim({
				claim:
					"the retire is refused naming active subscriptions, and the topic keeps its entry and stream",
				actual: {
					outcome,
					state: stateOf(await fixture.records.topic()),
					stream: await fixture.resources.topicPresent(),
				},
				expected: {
					outcome: "active-subscriptions",
					state: "active",
					stream: true,
				},
			});
		},

	"refuses a topic retire from a namespace that does not own the topic": async (
		fixture: ContractFixture,
	) => {
		await declared(fixture);
		const other = fixture.instance({ namespace: "other" });

		const outcome = await outcomeOf(other.retire([{ topic: fixture.topic }]));

		assertClaim({
			claim:
				"the retire is refused naming the owner, and the topic keeps its entry and stream",
			actual: {
				outcome,
				state: stateOf(await fixture.records.topic()),
				stream: await fixture.resources.topicPresent(),
			},
			expected: { outcome: "not-owner", state: "active", stream: true },
		});
	},

	"rejects an emit to a retired topic as retired and stores nothing": async (
		fixture: ContractFixture,
	) => {
		await declared(fixture);
		await fixture.instance().retire([{ topic: fixture.topic }]);
		const app = await startedProducer(fixture);

		const outcome = await outcomeOf(app.emit(fixture.topic, "after"));

		assertClaim({
			claim:
				"the emit is rejected with reason retired and the topic has no stream",
			actual: { outcome, stream: await fixture.resources.topicPresent() },
			expected: { outcome: "retired", stream: false },
		});
	},

	"deletes within one sweep period a position a start created after the retire deleted it":
		async (fixture: ContractFixture) => {
			await sweeping(fixture);
			await retiredCharge(fixture);

			await fixture.resources.createUnrecorded("charge");

			assertClaim({
				claim: "the start creates the position again after the retire",
				actual: await fixture.resources.positionPresent("charge"),
				expected: true,
			});

			await fixture.poll(
				"a sweep deletes the position created after the retire",
				async () => !(await fixture.resources.positionPresent("charge")),
				{ afterMs: LONGEST_SWEEP_PERIOD_MS },
			);
		},

	"ends a subscription recreated between a sweep's read of its retired entry and its delete as lost, and a second recreate restores it":
		async (fixture: ContractFixture) => {
			const hold = fixture.holds.positionDeletes();
			await sweeping(fixture, { positionDeletes: hold });
			await retiredCharge(fixture);
			await fixture.until(
				"a sweep reads the retired entry and reaches its delete",
				() => hold.held.items.includes("charge"),
				{ afterMs: LONGEST_SWEEP_PERIOD_MS },
			);
			const probe = new FakeProbe();
			const { app, charge } = await recreateCharge(fixture, { probe });
			await app.start();

			hold.release();
			await fixture.poll(
				"the recreated subscription ends once the sweep deletes its position",
				() => charge.state.status === "terminal",
			);
			await recreateCharge(fixture);
			const later = fixture.instance();
			later.topic(fixture.topic, { retention: SHORTEST_WINDOW });
			const handled = fixture.handler();
			later.on({ topic: fixture.topic, subscription: "charge" }, handled);
			await later.start();
			await later.emit(fixture.topic, "after", { id: "after-1" });
			await fixture.until(
				"the subscription recreated a second time handles a new event",
				() => handled.events.items.length > 0,
			);

			assertClaim({
				claim:
					"the raced recreate ends the subscription as lost and reports it, and the second recreate restores it",
				actual: {
					raced: ending(charge.state),
					reported: probe.subscriptionEndings.map(
						({ subscription, reason }) => ({
							subscription,
							reason,
						}),
					),
					restored: handled.ids,
				},
				expected: {
					raced: { reason: "lost", cause: "TopologyLostError" },
					reported: [{ subscription: "charge", reason: "lost" }],
					restored: ["after-1"],
				},
			});
		},

	"deletes within one sweep period every key of a retired topic a racing declaration created again":
		async (fixture: ContractFixture) => {
			await sweeping(fixture);
			await fixture.instance().retire([{ topic: fixture.topic }]);

			await fixture.resources.createUnrecorded("charge");

			assertClaim({
				claim:
					"the racing declaration creates the stream and position again after the retire",
				actual: {
					stream: await fixture.resources.topicPresent(),
					position: await fixture.resources.positionPresent("charge"),
				},
				expected: { stream: true, position: true },
			});

			await fixture.poll(
				"a sweep deletes the stream and position created after the retire",
				async () =>
					!(await fixture.resources.topicPresent()) &&
					!(await fixture.resources.positionPresent("charge")),
				{ afterMs: LONGEST_SWEEP_PERIOD_MS },
			);
		},
};
