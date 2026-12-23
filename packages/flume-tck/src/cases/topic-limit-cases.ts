import { Retention } from "@joaofnds/flume";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { byteCappedOutcome } from "../readings/byte-capped-outcome";
import { outcomeOf } from "../readings/outcome-of";
import { emitNumbered } from "../setups/emit-numbered";
import { reconciled } from "../setups/reconciled";
import { startedOwner } from "../setups/started-owner";
import { startedProducer } from "../setups/started-producer";

const HOUR_MS = 60 * 60 * 1000;
const RAISED_MAX_BYTES = 1_000_000;

export const topicLimitCases = {
	"refuses an emit as full once a topic holds maxEntries messages": async (
		fixture: ContractFixture,
	) => {
		const owner = await startedOwner(fixture, {
			retention: Retention.window({ maxAgeMs: HOUR_MS, maxEntries: 2 }),
		});
		await emitNumbered(owner, fixture.topic, 2);
		const producer = await startedProducer(fixture);

		const outcome = await outcomeOf(producer.emit(fixture.topic, 3));

		assertClaim({
			claim:
				"an emit to a topic holding maxEntries messages is refused as full",
			actual: outcome,
			expected: "full",
		});
	},

	"admits an emit below the maxEntries a reconcile raised": async (
		fixture: ContractFixture,
	) => {
		const owner = await startedOwner(fixture, {
			retention: Retention.window({ maxAgeMs: HOUR_MS, maxEntries: 1 }),
		});
		await owner.emit(fixture.topic, 1);
		await reconciled(
			fixture,
			Retention.window({ maxAgeMs: HOUR_MS, maxEntries: 2 }),
		);
		const producer = await startedProducer(fixture);

		const outcome = await outcomeOf(producer.emit(fixture.topic, 2));

		assertClaim({
			claim:
				"an emit to a topic below the maxEntries a reconcile raised is stored",
			actual: outcome,
			expected: "resolved",
		});
	},

	"refuses an emit as full when it would take a topic past maxBytes": async (
		fixture: ContractFixture,
	) => {
		const retention = Retention.window({ maxAgeMs: HOUR_MS, maxBytes: 1 });

		const outcome = await outcomeOf(
			startedOwner(fixture, { retention }).then((owner) =>
				owner.emit(fixture.topic, 1),
			),
		);

		assertClaim({
			claim:
				"an emit that would take the topic past maxBytes is refused as full, or the topic is refused naming retention.maxBytes by a broker that cannot cap bytes",
			actual: outcome,
			expected: byteCappedOutcome(fixture, "full"),
		});
	},

	"admits an emit within the maxBytes a reconcile raised": async (
		fixture: ContractFixture,
	) => {
		const retention = Retention.window({ maxAgeMs: HOUR_MS, maxBytes: 1 });
		const raised = Retention.window({
			maxAgeMs: HOUR_MS,
			maxBytes: RAISED_MAX_BYTES,
		});

		const outcome = await outcomeOf(
			startedOwner(fixture, { retention })
				.then(() => reconciled(fixture, raised))
				.then(() => startedProducer(fixture))
				.then((producer) => producer.emit(fixture.topic, 1)),
		);

		assertClaim({
			claim:
				"an emit within the maxBytes a reconcile raised is stored, or the topic is refused naming retention.maxBytes by a broker that cannot cap bytes",
			actual: outcome,
			expected: byteCappedOutcome(fixture, "resolved"),
		});
	},
};
