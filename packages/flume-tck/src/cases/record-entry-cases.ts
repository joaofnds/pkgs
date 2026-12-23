import {
	ParkingRejectedError,
	PermanentFailure,
	PublishRejectedError,
	Retention,
} from "@joaofnds/flume";
import { FakeProbe, MIN_RETENTION_AGE_MS } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractCase } from "../contract-case";
import { ContractFixture } from "../contract-fixture";
import { ending } from "../ending";
import { EntryChange } from "../record-entry";
import { LONGEST_SWEEP_PERIOD_MS } from "../sweep-period";

const OUTSIDE_ATTEMPTS_BOUND = 21;
const OUTSIDE_RETENTION_BOUND_MS = 1;
const UNSUPPORTED_VERSION = 2;
const EMITTED = 3;

function endsOnlyTheSubscriptionOf(
	change: EntryChange,
	reason: string,
): ContractCase {
	return async (fixture) => {
		await declaredEarlier(fixture, fixture.topic, ["charge", "audit"]);
		await fixture.rewriteSubscriptionEntry("charge", change);
		const app = fixture.instance();

		app.topic(fixture.topic);
		const charge = app.on(fixture.topic, "charge", fixture.handler());
		const audit = app.on(fixture.topic, "audit", fixture.handler());

		await app.start();

		await fixture.poll(
			"both subscriptions leave starting",
			() =>
				charge.state.status !== "starting" && audit.state.status !== "starting",
		);
		assertClaim({
			claim:
				"the subscription whose entry was written by another writer ends, and its sibling runs",
			actual: [ending(charge.state), ending(audit.state)],
			expected: [{ reason }, "running"],
		});
	};
}

function rejectsAnEmitToATopicWhoseEntry(
	change: EntryChange,
	cause: string,
): ContractCase {
	return async (fixture) => {
		await declaredEarlier(fixture, fixture.topic, []);
		await fixture.rewriteTopicEntry(change);
		const producer = fixture.instance();

		await producer.start();

		const emitted = await producer
			.emit(fixture.topic, "unreadable")
			.then(() => "stored", rejectionReason);

		assertClaim({
			claim: "the emit is rejected with the cause the topic's entry gives",
			actual: emitted,
			expected: cause,
		});
	};
}

function refusesParkingCallsOnASubscriptionWhoseEntry(
	change: EntryChange,
	reason: string,
): ContractCase {
	return async (fixture) => {
		const probe = new FakeProbe();
		const app = fixture.instance({ probe });

		app.topic(fixture.topic);
		app.on(
			fixture.topic,
			"charge",
			fixture.handler(async () => {
				throw new PermanentFailure("the order cannot be charged");
			}),
		);
		await app.start();
		await app.emit(fixture.topic, 1);
		await fixture.poll(
			"the delivery is parked",
			() => probe.parkedCalls.length > 0,
		);
		await fixture.rewriteSubscriptionEntry("charge", change);

		const listed = await app
			.parked(fixture.topic, "charge", { limit: 100 })
			.then(() => "listed", parkingRefusal);
		const redriven = await app
			.redrive(fixture.topic, "charge", { limit: 100 })
			.then(() => "redriven", parkingRefusal);

		assertClaim({
			claim:
				"listing and redriving each refuse with the cause the subscription's entry gives, and its parked message stays parked",
			actual: { listed, redriven, parked: await fixture.parkedCount("charge") },
			expected: { listed: reason, redriven: reason, parked: 1 },
		});
	};
}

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
			await declaredEarlier(fixture, fixture.topic, ["charge"]);
			await declaredEarlier(fixture, other, ["audit"]);
			await fixture.rewriteTopicEntry({
				settings: { maxAgeMs: OUTSIDE_RETENTION_BOUND_MS },
			});
			const app = fixture.instance();
			app.topic(fixture.topic);
			app.topic(other);
			const charge = app.on(fixture.topic, "charge", fixture.handler());
			const audit = app.on(other, "audit", fixture.handler());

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
			const retention = Retention.window({ maxAgeMs: MIN_RETENTION_AGE_MS });
			const turns = fixture.sweepTurns();
			const app = fixture.instance({ turns });
			app.topic(fixture.topic, { retention });
			app.topic(other, { retention });
			await app.start();
			for (const topic of [fixture.topic, other])
				for (let event = 1; event <= EMITTED; event += 1)
					await app.emit(topic, event);

			await fixture.rewriteTopicEntry({
				settings: { maxAgeMs: OUTSIDE_RETENTION_BOUND_MS },
			});
			await fixture.topicLengthReaching(0, {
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
				actual: await fixture.topicLength(),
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
		await declaredEarlier(fixture, fixture.topic, ["charge"]);
		await fixture.rewriteTopicEntry({
			fields: { version: UNSUPPORTED_VERSION },
		});
		await fixture.rewriteSubscriptionEntry("charge", {
			settings: { maxAttempts: OUTSIDE_ATTEMPTS_BOUND },
		});
		const stored = await fixture.storedEntries("charge");
		const app = fixture.instance();
		app.topic(fixture.topic);
		const charge = app.on(fixture.topic, "charge", fixture.handler());

		await app.start();

		await fixture.poll(
			"the subscription leaves starting",
			() => charge.state.status !== "starting",
		);

		assertClaim({
			claim: "the start leaves both entries as the other writer stored them",
			actual: await fixture.storedEntries("charge"),
			expected: stored,
		});
	},

	"reads a stored entry holding fields it does not know as the entry it extends":
		async (fixture: ContractFixture) => {
			await declaredEarlier(fixture, fixture.topic, ["charge"]);
			await fixture.rewriteTopicEntry({
				fields: { origin: "a later release" },
			});
			await fixture.rewriteSubscriptionEntry("charge", {
				settings: { priority: "high" },
			});
			const app = fixture.instance();
			app.topic(fixture.topic);
			const charge = app.on(fixture.topic, "charge", fixture.handler());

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

async function declaredEarlier(
	fixture: ContractFixture,
	topic: string,
	subscriptions: readonly string[],
): Promise<void> {
	const earlier = fixture.instance();

	earlier.topic(topic);
	for (const name of subscriptions) earlier.on(topic, name, fixture.handler());

	await earlier.declare();
}

function rejectionReason(error: unknown): unknown {
	return error instanceof PublishRejectedError ? error.reason : error;
}

function parkingRefusal(error: unknown): unknown {
	return error instanceof ParkingRejectedError ? error.reason : error;
}
