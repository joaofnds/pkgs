import {
	Clock,
	DeliveryMode,
	EventHandler,
	Flume,
	PermanentFailure,
	Retention,
	RetryPolicy,
	SystemClock,
} from "@joaofnds/flume";
import {
	FakeProbe,
	MIN_LEASE_MS,
	MIN_RETENTION_AGE_MS,
} from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { HolderPause } from "../holder-pause";
import { latestRetryStartMs } from "../retry-curve";
import { ShiftedClock } from "../shifted-clock";

const MAX_ATTEMPTS = 3;
const NEAR_AGE_MS = MIN_RETENTION_AGE_MS - MIN_LEASE_MS;

interface Broadcasting {
	readonly app: Flume;
	readonly probe: FakeProbe;
	readonly runs: number[];
}

async function broadcasting(
	fixture: ContractFixture,
	handle: (deliveryCount: number) => Promise<void>,
	{
		clock = new SystemClock(),
		retention,
		pause,
	}: { clock?: Clock; retention?: Retention; pause?: HolderPause } = {},
): Promise<Broadcasting> {
	const probe = new FakeProbe();
	const runs: number[] = [];
	const app = fixture.instance({ clock, probe, pause });
	const handler: EventHandler = {
		handle: async (event) => {
			runs.push(event.deliveryCount);
			await handle(event.deliveryCount);
		},
	};

	app.topic(fixture.topic, { retention });
	app.on(fixture.topic, "refresh-cache", handler, {
		delivery: DeliveryMode.Broadcast,
		leaseMs: MIN_LEASE_MS,
		retry: new RetryPolicy({ maxAttempts: MAX_ATTEMPTS }),
		slots: 2,
	});
	await app.start();

	return { app, probe, runs };
}

function droppedOutcome({ app, probe, runs }: Broadcasting) {
	return {
		runs,
		dropped: probe.droppedCalls.map((call) => call.cause),
		counted: app.status().subscriptions.map((sub) => sub.dropped),
	};
}

async function untilDropped(
	fixture: ContractFixture,
	{ probe }: Broadcasting,
	afterMs = 0,
): Promise<void> {
	await fixture.poll(
		"the delivery is dropped",
		() => probe.droppedCalls.length > 0,
		{ afterMs },
	);
}

export const broadcastDropCases = {
	"runs a failing broadcast delivery again in place on each of its attempts, then drops it as exhausted and counts it":
		async (fixture: ContractFixture) => {
			const subject = await broadcasting(fixture, async () => {
				throw new Error("the cache cannot refresh");
			});

			await subject.app.emit(fixture.topic, "refresh");
			await untilDropped(
				fixture,
				subject,
				latestRetryStartMs({
					failedAttempt: 1,
					retryLatenessMs: fixture.retryLatenessMs,
				}) +
					latestRetryStartMs({
						failedAttempt: 2,
						retryLatenessMs: fixture.retryLatenessMs,
					}),
			);

			assertClaim({
				claim:
					"the handler runs once per attempt on the instance, then the delivery drops as exhausted and counts in the subscription's status",
				actual: droppedOutcome(subject),
				expected: { runs: [1, 2, 3], dropped: ["exhausted"], counted: [1] },
			});
		},

	"drops a broadcast delivery whose handler throws PermanentFailure, without running it again, and counts it":
		async (fixture: ContractFixture) => {
			const subject = await broadcasting(fixture, async () => {
				throw new PermanentFailure("the cache entry is malformed");
			});

			await subject.app.emit(fixture.topic, "refresh");
			await untilDropped(fixture, subject);

			assertClaim({
				claim:
					"the handler runs once, then the delivery drops as permanent-failure and counts in the subscription's status",
				actual: droppedOutcome(subject),
				expected: { runs: [1], dropped: ["permanent-failure"], counted: [1] },
			});
		},

	"drops a failing broadcast delivery as retention-deadline when its message is too close to its topic's age for a retry, and counts it":
		async (fixture: ContractFixture) => {
			const clock = new ShiftedClock();
			const subject = await broadcasting(
				fixture,
				async () => {
					throw new Error("the cache cannot refresh");
				},
				{
					clock,
					retention: Retention.untilAcknowledged({
						maxAgeMs: MIN_RETENTION_AGE_MS,
					}),
				},
			);
			clock.shift(NEAR_AGE_MS);

			await subject.app.emit(fixture.topic, "refresh");
			await untilDropped(fixture, subject);

			assertClaim({
				claim:
					"the handler runs once, then the delivery drops as retention-deadline and counts in the subscription's status",
				actual: droppedOutcome(subject),
				expected: {
					runs: [1],
					dropped: ["retention-deadline"],
					counted: [1],
				},
			});
		},

	"sets aside a broadcast message its instance receives again while its handler still runs after a pause past the lease, and the running handler's acknowledgement settles it":
		async (fixture: ContractFixture) => {
			const pause = fixture.pause();
			const released = fixture.gate();
			const subject = await broadcasting(fixture, () => released.passed, {
				pause,
				retention: Retention.untilAcknowledged({
					maxAgeMs: MIN_RETENTION_AGE_MS,
				}),
			});

			await subject.app.emit(fixture.topic, "refresh");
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
					subject.probe.handledCalls.length +
						subject.probe.ackFailedCalls.length >
					0,
			);

			assertClaim({
				claim:
					"the handler runs once, and its acknowledgement goes through though the instance received the message again",
				actual: {
					runs: subject.runs,
					handled: subject.probe.handledCalls.length,
					ackFailures: subject.probe.ackFailedCalls.map(({ error }) => error),
				},
				expected: { runs: [1], handled: 1, ackFailures: [] },
			});

			await fixture.topicLengthReaching(0);
		},
};
