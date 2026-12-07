import { Flume, PermanentFailure, Retention } from "@joaofnds/flume";
import { MIN_RETENTION_AGE_MS } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { LONGEST_SWEEP_PERIOD_MS } from "../sweep-period";

const EMITTED = 3;

interface Backlog {
	readonly lag?: number;
	readonly parked: number;
}

function backlogOf(app: Flume, subscription: string): Backlog | undefined {
	const entry = app
		.status()
		.backlog.find((backlog) => backlog.subscription === subscription);
	if (entry === undefined) return undefined;

	return { lag: entry.lag, parked: entry.parked };
}

function holdsEveryEvent(backlog: Backlog | undefined): boolean {
	return (backlog?.lag ?? 0) + (backlog?.parked ?? 0) === EMITTED;
}

export const backlogCases = {
	"shows in status() what each subscription has yet to receive as its lag and what its parking holds":
		async (fixture: ContractFixture) => {
			const app = fixture.instance();
			app.topic(fixture.topic, {
				retention: Retention.window({ maxAgeMs: MIN_RETENTION_AGE_MS }),
			});
			app.on(
				fixture.topic,
				"charge",
				fixture.handler(async () => {
					throw new PermanentFailure("the order cannot be charged");
				}),
			);
			await app.start();
			const idle = fixture.instance();
			idle.on(fixture.topic, "audit", fixture.handler());
			await idle.declare();
			for (let event = 1; event <= EMITTED; event += 1)
				await app.emit(fixture.topic, event);

			await fixture.poll(
				"a sweep reads a backlog holding every event for each subscription",
				() =>
					holdsEveryEvent(backlogOf(app, "charge")) &&
					holdsEveryEvent(backlogOf(app, "audit")),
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
