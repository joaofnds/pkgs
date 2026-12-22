import {
	Flume,
	PublishRejectedError,
	Retention,
	RetireRejectedError,
} from "@joaofnds/flume";
import { FakeProbe, MIN_RETENTION_AGE_MS } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { ending } from "../ending";
import { PositionDeleteHold } from "../position-delete-hold";
import { RecordEntry } from "../record-entry";
import { LONGEST_SWEEP_PERIOD_MS } from "../sweep-period";

/** The shortest age a topic keeps its messages, so a sweep runs every tenth of it. */
const SWEPT = Retention.window({ maxAgeMs: MIN_RETENTION_AGE_MS });

function stateOf(entry: RecordEntry | undefined): unknown {
	return entry?.kind === "present" ? entry.state : entry;
}

function refusal(error: unknown): unknown {
	return error instanceof RetireRejectedError ? error.reason : error;
}

function rejectionReason(error: unknown): unknown {
	return error instanceof PublishRejectedError ? error.reason : error;
}

async function declaredTopic(fixture: ContractFixture): Promise<void> {
	const owner = fixture.instance();
	owner.topic(fixture.topic);
	await owner.declare();
}

async function declaredCharge(fixture: ContractFixture): Promise<void> {
	const earlier = fixture.instance();
	earlier.topic(fixture.topic);
	earlier.on(fixture.topic, "charge", fixture.handler());
	await earlier.declare();
}

/** Starts an instance that declares the topic with the shortest age, so it sweeps the topic every few seconds. */
async function sweeping(
	fixture: ContractFixture,
	positionDeletes?: PositionDeleteHold,
): Promise<void> {
	const app = fixture.instance({ positionDeletes });
	app.topic(fixture.topic, { retention: SWEPT });
	await app.start();
}

async function retiredCharge(fixture: ContractFixture): Promise<void> {
	const declaring = fixture.instance();
	declaring.topic(fixture.topic, { retention: SWEPT });
	declaring.on(fixture.topic, "charge", fixture.handler());
	await declaring.declare();

	await fixture
		.instance()
		.retire([{ topic: fixture.topic, subscription: "charge" }]);
}

/** The subscriptions whose gaps the instance's status counts, which it reads back from the server after it reports one. */
function subscriptionsWithAGap(app: Flume): string[] {
	return app
		.status()
		.gaps.filter((gaps) => gaps.unknown.count > 0)
		.map((gaps) => gaps.subscription);
}

export const retireCases = {
	"retires a subscription by writing its entry as a tombstone and deleting its position":
		async (fixture: ContractFixture) => {
			await declaredCharge(fixture);
			const [, first] = await fixture.entries("charge");
			const retiring = fixture.instance();

			await retiring.retire([{ topic: fixture.topic, subscription: "charge" }]);

			const [, retired] = await fixture.entries("charge");
			assertClaim({
				claim:
					"the entry keeps its settings, owner and first-declared time as a tombstone, and the position is gone",
				actual: {
					entry: retired,
					position: await fixture.positionPresent("charge"),
				},
				expected: {
					entry: { ...first, state: "retired" },
					position: false,
				},
			});
		},

	"deletes the position of a subscription a crashed retire left tombstoned on a rerun":
		async (fixture: ContractFixture) => {
			await declaredCharge(fixture);
			await fixture.tombstone("charge");
			const rerun = fixture.instance();

			await rerun.retire([{ topic: fixture.topic, subscription: "charge" }]);

			assertClaim({
				claim:
					"the rerun deletes the position the crashed retire left, and the entry stays a tombstone",
				actual: {
					state: stateOf((await fixture.entries("charge"))[1]),
					position: await fixture.positionPresent("charge"),
				},
				expected: {
					state: "retired",
					position: false,
				},
			});
		},

	"ends a retired subscription as retired on an instance that starts after the retire":
		async (fixture: ContractFixture) => {
			await declaredCharge(fixture);
			const retiring = fixture.instance();
			await retiring.retire([{ topic: fixture.topic, subscription: "charge" }]);
			const previous = fixture.instance();
			previous.topic(fixture.topic);
			const charge = previous.on(fixture.topic, "charge", fixture.handler());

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
			const charge = app.on(fixture.topic, "charge", fixture.handler());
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
			const charge = app.on(fixture.topic, "charge", fixture.handler());
			app.on(fixture.topic, "audit", fixture.handler());
			await app.start();

			await fixture
				.instance()
				.retire([{ topic: fixture.topic, subscription: "charge" }]);
			await fixture.poll(
				"the retired subscription ends",
				() => charge.state.status === "terminal",
			);
			await fixture.deletePosition("audit");
			await fixture.poll(
				"the sibling whose position was deleted reports its gap",
				() =>
					probe.gapCalls.some((gap) => gap.subscription === "audit") &&
					subscriptionsWithAGap(app).includes("audit"),
			);

			assertClaim({
				claim:
					"the retired subscription ends as retired with no gap, and only the lost sibling reports one",
				actual: {
					charge: ending(charge.state),
					gaps: probe.gapCalls.map((gap) => gap.subscription),
					status: subscriptionsWithAGap(app),
				},
				expected: {
					charge: { reason: "retired" },
					gaps: ["audit"],
					status: ["audit"],
				},
			});
		},

	"ends a subscription retired while its only slot is busy, between its reads, as retired":
		async (fixture: ContractFixture) => {
			const busy = fixture.gate();
			const handler = fixture.handler(() => busy.passed);
			const app = fixture.instance();
			app.topic(fixture.topic);
			const charge = app.on(fixture.topic, "charge", handler, { slots: 1 });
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
			await declaredCharge(fixture);
			const retiring = fixture.instance();

			await retiring.retire([
				{ topic: fixture.topic, subscription: "charge" },
				{ topic: fixture.topic },
			]);

			assertClaim({
				claim: "the topic entry is a tombstone and its stream is gone",
				actual: {
					state: stateOf(await fixture.topicRecord()),
					stream: await fixture.topicPresent(),
				},
				expected: { state: "retired", stream: false },
			});
		},

	"deletes the stream of a topic a crashed retire left tombstoned on a rerun":
		async (fixture: ContractFixture) => {
			await declaredTopic(fixture);
			await fixture.tombstoneTopic();
			const rerun = fixture.instance();

			await rerun.retire([{ topic: fixture.topic }]);

			assertClaim({
				claim:
					"the rerun deletes the stream the crashed retire left, and the entry stays a tombstone",
				actual: {
					state: stateOf(await fixture.topicRecord()),
					stream: await fixture.topicPresent(),
				},
				expected: { state: "retired", stream: false },
			});
		},

	"refuses to retire a topic with an active subscription, leaving the topic as it was":
		async (fixture: ContractFixture) => {
			await declaredCharge(fixture);
			const retiring = fixture.instance();

			const outcome = await retiring
				.retire([{ topic: fixture.topic }])
				.then(() => "retired", refusal);

			assertClaim({
				claim:
					"the retire is refused naming active subscriptions, and the topic keeps its entry and stream",
				actual: {
					outcome,
					state: stateOf(await fixture.topicRecord()),
					stream: await fixture.topicPresent(),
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
		await declaredTopic(fixture);
		const other = fixture.instance({ namespace: "other" });

		const outcome = await other
			.retire([{ topic: fixture.topic }])
			.then(() => "retired", refusal);

		assertClaim({
			claim:
				"the retire is refused naming the owner, and the topic keeps its entry and stream",
			actual: {
				outcome,
				state: stateOf(await fixture.topicRecord()),
				stream: await fixture.topicPresent(),
			},
			expected: { outcome: "not-owner", state: "active", stream: true },
		});
	},

	"rejects an emit to a retired topic as retired and stores nothing": async (
		fixture: ContractFixture,
	) => {
		await declaredTopic(fixture);
		await fixture.instance().retire([{ topic: fixture.topic }]);
		const app = fixture.instance();
		await app.start();

		const outcome = await app
			.emit(fixture.topic, "after")
			.then(() => "stored", rejectionReason);

		assertClaim({
			claim:
				"the emit is rejected with reason retired and the topic has no stream",
			actual: { outcome, stream: await fixture.topicPresent() },
			expected: { outcome: "retired", stream: false },
		});
	},

	"deletes within one sweep period a position a start created after the retire deleted it":
		async (fixture: ContractFixture) => {
			await sweeping(fixture);
			await retiredCharge(fixture);

			await fixture.createResources("charge");
			assertClaim({
				claim: "the start creates the position again after the retire",
				actual: await fixture.positionPresent("charge"),
				expected: true,
			});

			await fixture.poll(
				"a sweep deletes the position created after the retire",
				async () => !(await fixture.positionPresent("charge")),
				{ afterMs: LONGEST_SWEEP_PERIOD_MS },
			);
		},

	"ends a subscription recreated between a sweep's read of its retired entry and its delete as lost, and a second recreate restores it":
		async (fixture: ContractFixture) => {
			const hold = fixture.positionDeleteHold();
			await sweeping(fixture, hold);
			await retiredCharge(fixture);
			await fixture.until(
				"a sweep reads the retired entry and reaches its delete",
				() => hold.held.items.includes("charge"),
				{ afterMs: LONGEST_SWEEP_PERIOD_MS },
			);
			const probe = new FakeProbe();
			const recreating = fixture.instance({ probe });
			recreating.topic(fixture.topic, { retention: SWEPT });
			const charge = recreating.on(fixture.topic, "charge", fixture.handler());
			await recreating.declare({
				recreate: [{ topic: fixture.topic, subscription: "charge" }],
			});
			await recreating.start();

			hold.release();
			await fixture.poll(
				"the recreated subscription ends once the sweep deletes its position",
				() => charge.state.status === "terminal",
			);
			const again = fixture.instance();
			again.topic(fixture.topic, { retention: SWEPT });
			again.on(fixture.topic, "charge", fixture.handler());
			await again.declare({
				recreate: [{ topic: fixture.topic, subscription: "charge" }],
			});
			const later = fixture.instance();
			later.topic(fixture.topic, { retention: SWEPT });
			const handled = fixture.handler();
			later.on(fixture.topic, "charge", handled);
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
					restored: handled.events.items.map((event) => event.id),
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

			await fixture.createResources("charge");
			assertClaim({
				claim:
					"the racing declaration creates the stream and position again after the retire",
				actual: {
					stream: await fixture.topicPresent(),
					position: await fixture.positionPresent("charge"),
				},
				expected: { stream: true, position: true },
			});

			await fixture.poll(
				"a sweep deletes the stream and position created after the retire",
				async () =>
					!(await fixture.topicPresent()) &&
					!(await fixture.positionPresent("charge")),
				{ afterMs: LONGEST_SWEEP_PERIOD_MS },
			);
		},
};
