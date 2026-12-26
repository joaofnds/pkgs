import { Retention } from "@joaofnds/flume";

import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { HOUR_MS } from "../hour";
import { outcomeOf } from "../readings/outcome-of";
import { emitNumbered } from "../setups/emit-numbered";
import { reconciled } from "../setups/reconciled";
import { startedOwner } from "../setups/started-owner";
import { startedProducer } from "../setups/started-producer";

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
			expected: "PublishRefusedError: full",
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
};
