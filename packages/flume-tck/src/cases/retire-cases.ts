import { PublishRejectedError, RetireRejectedError } from "@joaofnds/flume";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { ending } from "../ending";
import { RecordEntry } from "../record-entry";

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
};
