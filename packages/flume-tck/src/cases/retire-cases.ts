import { FakeProbe } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { ending } from "../readings/ending";
import { outcomeOf } from "../readings/outcome-of";
import { parkingCalls, refusedAs } from "../readings/parking-calls";
import { stateOf } from "../readings/state-of";
import { unknownGapsOf } from "../readings/unknown-gaps-of";
import { declared } from "../setups/declared";
import { recreateCharge } from "../setups/recreate-charge";
import { recreatedUnderADelete } from "../setups/recreated-under-a-delete";
import { retiredCharge } from "../setups/retired-charge";
import { startedProducer } from "../setups/started-producer";
import { sweeping } from "../setups/sweeping";
import { untilTwoSweepsEnd } from "../setups/until-two-sweeps-end";
import { SHORTEST_WINDOW } from "../shortest-retention";

export const retireCases = {
	"retires a subscription by writing its entry as a tombstone and deleting its position":
		async (fixture: ContractFixture) => {
			await declared(fixture, { subscriptions: ["charge"] });
			const first = await fixture.records.presentSubscription("charge");
			const retiring = fixture.instance();

			await retiring.retire([fixture.subscription("charge")]);

			const retired = await fixture.records.presentSubscription("charge");

			assertClaim({
				claim:
					"the entry keeps its settings, owner and first-declared time as a tombstone, and the position is gone",
				actual: {
					entry: retired,
					position: await fixture.resources.positionParts("charge"),
				},
				expected: {
					entry: { ...first, state: "retired" },
					position: [],
				},
			});
		},

	"deletes the position of a subscription a crashed retire left tombstoned on a rerun":
		async (fixture: ContractFixture) => {
			await declared(fixture, { subscriptions: ["charge"] });
			await fixture.records.tombstoneSubscription("charge");
			const rerun = fixture.instance();

			await rerun.retire([fixture.subscription("charge")]);

			const [, entry] = await fixture.records.topicAnd("charge");
			assertClaim({
				claim:
					"the rerun deletes the position the crashed retire left, and the entry stays a tombstone",
				actual: {
					state: stateOf(entry),
					position: await fixture.resources.positionParts("charge"),
				},
				expected: {
					state: "retired",
					position: [],
				},
			});
		},

	"ends a retired subscription as retired on an instance that starts after the retire":
		async (fixture: ContractFixture) => {
			await declared(fixture, { subscriptions: ["charge"] });
			const retiring = fixture.instance();
			await retiring.retire([fixture.subscription("charge")]);
			const previous = fixture.instance();
			previous.topic(fixture.topic);
			const charge = previous.on(
				fixture.subscription("charge"),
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
			const charge = app.on(fixture.subscription("charge"), fixture.handler());
			await app.start();
			const retiring = fixture.instance();

			await retiring.retire([fixture.subscription("charge")]);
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
			const charge = app.on(fixture.subscription("charge"), fixture.handler());
			app.on(fixture.subscription("audit"), fixture.handler());
			await app.start();

			await fixture.instance().retire([fixture.subscription("charge")]);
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
			const charge = app.on(fixture.subscription("charge"), handler, {
				slots: 1,
			});
			await app.start();
			await app.emit(fixture.topic, 1);
			await fixture.until(
				"the handler holds the only slot",
				() => handler.events.items.length === 1,
			);

			await fixture.instance().retire([fixture.subscription("charge")]);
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
				fixture.subscription("charge"),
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

	"deletes the stream a subscription created ahead of its topic's owner once the subscription is retired":
		async (fixture: ContractFixture) => {
			const app = fixture.instance();
			app.on(fixture.subscription("charge"), fixture.handler());
			await app.declare();

			const outcome = await outcomeOf(
				app.retire([fixture.subscription("charge"), { topic: fixture.topic }]),
			);

			assertClaim({
				claim: "the retire is accepted and the stream is gone",
				actual: { outcome, stream: await fixture.resources.topicPresent() },
				expected: { outcome: "resolved", stream: false },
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
					outcome: "RetireRejectedError: active-subscriptions",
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
			claim: "the retire is refused naming the owner",
			actual: outcome,
			expected: "RetireRejectedError: not-owner",
		});
		assertClaim({
			claim: "the topic keeps its entry and stream",
			actual: {
				state: stateOf(await fixture.records.topic()),
				stream: await fixture.resources.topicPresent(),
			},
			expected: { state: "active", stream: true },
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
			expected: { outcome: "PublishRejectedError: retired", stream: false },
		});
	},

	"deletes within two sweeps a position a start created after the retire deleted it":
		async (fixture: ContractFixture) => {
			const deletes = fixture.holds.deletes();
			const turns = fixture.holds.sweepTurns();
			await sweeping(fixture, { deletes, turns });
			await retiredCharge(fixture);
			await fixture.resources.createUnrecorded("charge");
			const created = await fixture.resources.positionPresent("charge");

			deletes.release();
			await untilTwoSweepsEnd(fixture, turns);

			assertClaim({
				claim:
					"the start creates the position again after the retire, and two sweeps later no part of it is left",
				actual: {
					created,
					left: await fixture.resources.positionParts("charge"),
				},
				expected: { created: true, left: [] },
			});
		},

	"ends a subscription recreated between a sweep's read of its retired entry and its delete as lost":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();

			const charge = await recreatedUnderADelete(fixture, probe);

			assertClaim({
				claim: "the raced subscription ends as lost and reports it",
				actual: {
					ending: ending(charge.state),
					reported: probe.subscriptionEndedCalls.map(
						({ subscription, reason }) => ({
							subscription,
							reason,
						}),
					),
				},
				expected: {
					ending: { reason: "lost", cause: "TopologyLostError" },
					reported: [{ subscription: "charge", reason: "lost" }],
				},
			});
		},

	"restores with another recreate a subscription a racing sweep deleted":
		async (fixture: ContractFixture) => {
			await recreatedUnderADelete(fixture, new FakeProbe());
			await recreateCharge(fixture);
			const later = fixture.instance();
			const handled = fixture.handler();
			later.topic(fixture.topic, { retention: SHORTEST_WINDOW });
			later.on(fixture.subscription("charge"), handled);
			await later.start();

			await later.emit(fixture.topic, "after", { id: "after-1" });
			await fixture.until(
				"the subscription recreated a second time handles a new event",
				() => handled.events.items.length > 0,
			);

			assertClaim({
				claim: "the restored subscription handles the event emitted after it",
				actual: handled.ids,
				expected: ["after-1"],
			});
		},

	"refuses to list or redrive the parked messages of a retired subscription":
		async (fixture: ContractFixture) => {
			await retiredCharge(fixture);
			const caller = await startedProducer(fixture);

			assertClaim({
				claim: "listing and redriving are each refused as retired",
				actual: await parkingCalls(caller, fixture.subscription("charge")),
				expected: refusedAs("retired"),
			});
		},

	"deletes within two sweeps the stream and position of a retired topic a racing declaration created again":
		async (fixture: ContractFixture) => {
			const deletes = fixture.holds.deletes();
			const turns = fixture.holds.sweepTurns();
			await sweeping(fixture, { deletes, turns });
			await retiredCharge(fixture);
			await fixture.instance().retire([{ topic: fixture.topic }]);
			await fixture.resources.createUnrecorded("charge");
			const created = {
				stream: await fixture.resources.topicPresent(),
				position: await fixture.resources.positionPresent("charge"),
			};

			deletes.release();
			await untilTwoSweepsEnd(fixture, turns);

			assertClaim({
				claim:
					"the racing declaration creates the stream and position again after the retire, and two sweeps later nothing of either is left",
				actual: {
					created,
					stream: await fixture.resources.topicPresent(),
					position: await fixture.resources.positionParts("charge"),
				},
				expected: {
					created: { stream: true, position: true },
					stream: false,
					position: [],
				},
			});
		},
};
