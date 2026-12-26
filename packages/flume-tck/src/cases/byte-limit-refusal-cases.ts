import { Retention } from "@joaofnds/flume";

import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { HOUR_MS } from "../hour";
import { outcomeOf } from "../readings/outcome-of";
import { startedOwner } from "../setups/started-owner";

export const byteLimitRefusalCases = {
	"refuses a topic declared with maxBytes": async (
		fixture: ContractFixture,
	) => {
		const retention = Retention.window({ maxAgeMs: HOUR_MS, maxBytes: 1 });

		const outcome = await outcomeOf(startedOwner(fixture, { retention }));

		assertClaim({
			claim: "the start is refused naming retention.maxBytes",
			actual: outcome,
			expected: "InvalidDeclarationError: retention.maxBytes",
		});
	},
};
