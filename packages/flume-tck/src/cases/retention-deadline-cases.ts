import { MIN_LEASE_MS, MIN_RETENTION_AGE_MS } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { fails } from "../handlers/fails";
import { failsFirstAttempt } from "../handlers/fails-first-attempt";
import { AgedCharge } from "../setups/aged-charge";
import { ShiftedClock } from "../shifted-clock";

const NEAR_AGE_MS = MIN_RETENTION_AGE_MS - MIN_LEASE_MS;

export const retentionDeadlineCases = {
	"parks a failing delivery as retention-deadline when its message is too close to its topic's age for a retry":
		async (fixture: ContractFixture) => {
			const clock = new ShiftedClock();
			const aged = await AgedCharge.start(fixture, clock, fails);
			clock.shift(NEAR_AGE_MS);

			await aged.app.emit(fixture.topic, 1);
			await aged.untilSettledOrRetried();

			assertClaim({
				claim:
					"the handler runs once, then the delivery parks as retention-deadline",
				actual: aged.outcome,
				expected: { runs: [1], handled: 0, parked: ["retention-deadline"] },
			});
		},

	"acknowledges a delivery whose handler succeeds when its message is close to its topic's age":
		async (fixture: ContractFixture) => {
			const clock = new ShiftedClock();
			const aged = await AgedCharge.start(fixture, clock);
			clock.shift(NEAR_AGE_MS);

			await aged.app.emit(fixture.topic, 1);
			await aged.untilSettledOrRetried();

			assertClaim({
				claim: "the handler runs once and its delivery is acknowledged",
				actual: aged.outcome,
				expected: { runs: [1], handled: 1, parked: [] },
			});
		},

	"retries a failing delivery its topic's age leaves time for, measured on the server's clock while the instance's clock runs ahead":
		async (fixture: ContractFixture) => {
			const aged = await AgedCharge.start(
				fixture,
				new ShiftedClock(NEAR_AGE_MS),
				failsFirstAttempt,
			);

			await aged.app.emit(fixture.topic, 1);
			await aged.untilHandledOrParkedAfter(0);

			assertClaim({
				claim:
					"the failed delivery is retried and its retry acknowledged, not parked",
				actual: aged.outcome,
				expected: { runs: [1, 2], handled: 1, parked: [] },
			});
		},

	"retries a failing redriven delivery whatever its topic's age, since its redrive route has none":
		async (fixture: ContractFixture) => {
			const clock = new ShiftedClock();
			const aged = await AgedCharge.start(fixture, clock, failsFirstAttempt);
			clock.shift(NEAR_AGE_MS);
			await aged.app.emit(fixture.topic, 1);
			await aged.untilParked();

			await aged.app.redrive(
				{ topic: fixture.topic, subscription: "charge" },
				{ limit: 10 },
			);
			await aged.untilHandledOrParkedAfter(1);

			assertClaim({
				claim:
					"the redriven delivery is retried and its retry acknowledged, not parked again",
				actual: aged.outcome,
				expected: {
					runs: [1, 1, 2],
					handled: 1,
					parked: ["retention-deadline"],
				},
			});
		},
};
