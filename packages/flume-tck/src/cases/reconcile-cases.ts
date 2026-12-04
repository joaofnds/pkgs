import { Retention } from "@joaofnds/flume";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const RACING_WRITERS = 8;

export const reconcileCases = {
	"writes an owned topic's reconciled settings to its entry, keeping its owner and first declaration time":
		async (fixture: ContractFixture) => {
			const earlier = fixture.instance();
			earlier.topic(fixture.topic, {
				retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
			});
			await earlier.declare();
			const first = await fixture.topicEntry();
			const later = fixture.instance();
			later.topic(fixture.topic, {
				retention: Retention.untilAcknowledged({ maxAgeMs: DAY_MS }),
			});

			await later.declare({ reconcile: true });

			assertClaim({
				claim:
					"the reconciled entry holds the declared settings with the owner, first-declared time and state it had",
				actual: await fixture.topicEntry(),
				expected: {
					...first,
					settings: { strategy: "untilAcknowledged", maxAgeMs: DAY_MS },
				},
			});
		},

	"lets one of several writers holding the same read replace an entry": async (
		fixture: ContractFixture,
	) => {
		const app = fixture.instance();
		app.topic(fixture.topic);
		await app.declare();

		const replaced =
			await fixture.replaceTopicEntryConcurrently(RACING_WRITERS);

		assertClaim({
			claim: "exactly one of the writers that read the same entry replaces it",
			actual: replaced,
			expected: 1,
		});
	},
};
