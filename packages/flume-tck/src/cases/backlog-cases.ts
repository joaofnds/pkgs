import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { declines } from "../handlers/declines";
import { backlogOf } from "../readings/backlog-of";
import { backlogSize } from "../readings/backlog-size";
import { emitNumbered } from "../setups/emit-numbered";
import { SHORTEST_WINDOW } from "../shortest-retention";
import { LONGEST_SWEEP_PERIOD_MS } from "../sweep-period";

const EMITTED = 3;

export const backlogCases = {
	"shows in status() what each subscription has yet to receive as its lag and what its parking holds":
		async (fixture: ContractFixture) => {
			const app = fixture.instance();
			app.topic(fixture.topic, {
				retention: SHORTEST_WINDOW,
			});
			app.on(
				{ topic: fixture.topic, subscription: "charge" },
				fixture.handler(declines),
			);
			await app.start();
			const idle = fixture.instance();
			idle.on(
				{ topic: fixture.topic, subscription: "audit" },
				fixture.handler(),
			);
			await idle.declare();
			await emitNumbered(app, fixture.topic, EMITTED);

			await fixture.poll(
				"a sweep reads a backlog holding every event for each subscription",
				() =>
					backlogSize(backlogOf(app, "charge")) === EMITTED &&
					backlogSize(backlogOf(app, "audit")) === EMITTED,
				{ afterMs: LONGEST_SWEEP_PERIOD_MS },
			);

			assertClaim({
				claim:
					"status() shows a subscription that parked every event with no lag and every event parked, and a subscription with no running instance with every event as its lag and none parked",
				actual: {
					charge: backlogOf(app, "charge"),
					audit: backlogOf(app, "audit"),
				},
				expected: {
					charge: { lag: 0, parked: EMITTED },
					audit: { lag: EMITTED, parked: 0 },
				},
			});
		},
};
