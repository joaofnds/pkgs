import { Retention } from "@joaofnds/flume";
import {
	MIN_LEASE_MS,
	MIN_RETENTION_AGE_MS,
} from "@joaofnds/flume/adapter/testing";

import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { declines } from "../handlers/declines";
import { fails } from "../handlers/fails";
import { retryBudgetMs } from "../retry-curve";
import { ServerTimeAhead } from "../server-time-ahead";
import {
	BROADCAST_ATTEMPTS,
	BroadcastRefresher,
} from "../setups/broadcast-refresher";

const NEAR_AGE_MS = MIN_RETENTION_AGE_MS - MIN_LEASE_MS;
const SHORTEST_UNTIL_ACKNOWLEDGED = Retention.untilAcknowledged({
	maxAgeMs: MIN_RETENTION_AGE_MS,
});

export const broadcastDropCases = {
	"runs a failing broadcast delivery again in place on each of its attempts, then drops it as exhausted and counts it":
		async (fixture: ContractFixture) => {
			const refresher = await BroadcastRefresher.start(fixture, fails);

			await refresher.app.emit(fixture.topic, "refresh");
			await refresher.untilDropped({
				afterMs: retryBudgetMs({
					attempts: BROADCAST_ATTEMPTS,
					retryLatenessMs: fixture.retryLatenessMs,
				}),
			});

			assertClaim({
				claim:
					"the handler runs once per attempt on the instance, then the delivery drops as exhausted and counts in the subscription's status",
				actual: refresher.outcome,
				expected: { runs: [1, 2, 3], dropped: ["exhausted"], counted: [1] },
			});
		},

	"drops a broadcast delivery whose handler throws PermanentFailure, without running it again, and counts it":
		async (fixture: ContractFixture) => {
			const refresher = await BroadcastRefresher.start(fixture, declines);

			await refresher.app.emit(fixture.topic, "refresh");
			await refresher.untilDropped();

			assertClaim({
				claim:
					"the handler runs once, then the delivery drops as permanent-failure and counts in the subscription's status",
				actual: refresher.outcome,
				expected: { runs: [1], dropped: ["permanent-failure"], counted: [1] },
			});
		},

	"drops a failing broadcast delivery as retention-deadline when its message is too close to its topic's age for a retry, and counts it":
		async (fixture: ContractFixture) => {
			const refresher = await BroadcastRefresher.start(fixture, fails, {
				serverTime: new ServerTimeAhead(NEAR_AGE_MS),
				retention: SHORTEST_UNTIL_ACKNOWLEDGED,
			});

			await refresher.app.emit(fixture.topic, "refresh");
			await refresher.untilDropped();

			assertClaim({
				claim:
					"the handler runs once, then the delivery drops as retention-deadline and counts in the subscription's status",
				actual: refresher.outcome,
				expected: {
					runs: [1],
					dropped: ["retention-deadline"],
					counted: [1],
				},
			});
		},

	"sets aside a broadcast message its instance receives again while its handler still runs after a pause past the lease, and the running handler's acknowledgement settles it":
		async (fixture: ContractFixture) => {
			const pause = fixture.holds.pause();
			const released = fixture.holds.gate();
			const refresher = await BroadcastRefresher.start(
				fixture,
				() => released.passed,
				{
					pause,
					retention: SHORTEST_UNTIL_ACKNOWLEDGED,
				},
			);

			await refresher.app.emit(fixture.topic, "refresh");
			await fixture.until(
				"the instance receives the message again once its lease ends",
				() => pause.deliveries.items.length === 2,
				{ afterMs: MIN_LEASE_MS },
			);
			pause.resume();
			released.open();
			await fixture.poll(
				"the running handler's acknowledgement is answered",
				() =>
					refresher.probe.handledCalls.length +
						refresher.probe.ackFailedCalls.length >
					0,
			);

			assertClaim({
				claim:
					"the handler runs once, and its acknowledgement goes through though the instance received the message again",
				actual: {
					runs: refresher.handler.deliveryCounts,
					handled: refresher.probe.handledCalls.length,
					ackFailures: refresher.probe.ackFailedCalls.map(({ error }) => error),
				},
				expected: { runs: [1], handled: 1, ackFailures: [] },
			});

			await fixture.resources.topicLengthReaching(0);
		},
};
