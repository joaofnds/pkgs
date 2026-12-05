import { PublishRejectedError } from "@joaofnds/flume";
import { assertClaim } from "../assert-claim";
import { ContractCase } from "../contract-case";
import { ContractFixture } from "../contract-fixture";
import { ending } from "../ending";
import { EntryChange } from "../record-entry";

const OUTSIDE_ATTEMPTS_BOUND = 21;
const OUTSIDE_RETENTION_BOUND_MS = 1;
const UNSUPPORTED_VERSION = 2;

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
