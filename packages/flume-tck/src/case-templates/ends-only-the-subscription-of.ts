import { assertClaim } from "../assert-claim";
import { ContractCase } from "../contract-case";
import { ending } from "../readings/ending";
import { EntryChange } from "../record-entry";
import { declared } from "../setups/declared";

export function endsOnlyTheSubscriptionOf(
	change: EntryChange,
	reason: string,
): ContractCase {
	return async (fixture) => {
		await declared(fixture, { subscriptions: ["charge", "audit"] });
		await fixture.records.rewriteSubscription("charge", change);

		const app = fixture.instance();

		app.topic(fixture.topic);

		const charge = app.on(
			{ topic: fixture.topic, subscription: "charge" },
			fixture.handler(),
		);
		const audit = app.on(
			{ topic: fixture.topic, subscription: "audit" },
			fixture.handler(),
		);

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
