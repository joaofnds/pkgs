import { Retention } from "@joaofnds/flume";

import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { HOUR_MS } from "../hour";
import { outcomeOf } from "../readings/outcome-of";
import { reconciled } from "../setups/reconciled";
import { startedOwner } from "../setups/started-owner";
import { startedProducer } from "../setups/started-producer";

const ONE_BYTE = Retention.window({ maxAgeMs: HOUR_MS, maxBytes: 1 });

export const byteLimitCases = {
	"refuses an emit as full when it would take a topic past maxBytes": async (
		fixture: ContractFixture,
	) => {
		const owner = await startedOwner(fixture, { retention: ONE_BYTE });

		const outcome = await outcomeOf(owner.emit(fixture.topic, 1));

		assertClaim({
			claim:
				"an emit that would take the topic past maxBytes is refused as full",
			actual: outcome,
			expected: "PublishRefusedError: full",
		});
	},

	"admits an emit within the maxBytes a reconcile raised": async (
		fixture: ContractFixture,
	) => {
		await startedOwner(fixture, { retention: ONE_BYTE });
		await reconciled(
			fixture,
			Retention.window({ maxAgeMs: HOUR_MS, maxBytes: 1_000_000 }),
		);
		const producer = await startedProducer(fixture);

		const outcome = await outcomeOf(producer.emit(fixture.topic, 1));

		assertClaim({
			claim: "an emit within the maxBytes a reconcile raised is stored",
			actual: outcome,
			expected: "resolved",
		});
	},
};
