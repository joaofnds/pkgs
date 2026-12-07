import {
	Flume,
	MIN_LEASE_MS,
	MIN_RETENTION_AGE_MS,
	Retention,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { CollectingHandler } from "../collecting-handler";
import { ContractFixture } from "../contract-fixture";
import { latestRetryStartMs } from "../retry-curve";
import { ShiftedClock } from "../shifted-clock";

const NEAR_AGE_MS = MIN_RETENTION_AGE_MS - MIN_LEASE_MS;

interface AgedSubscription {
	readonly app: Flume;
	readonly probe: FakeProbe;
	readonly handler: CollectingHandler;
}

async function agedSubscription(
	fixture: ContractFixture,
	{
		clock,
		failsOn,
	}: { clock: ShiftedClock; failsOn: (deliveryCount: number) => boolean },
): Promise<AgedSubscription> {
	const probe = new FakeProbe();
	const app = fixture.instance({ clock, probe });
	const handler = fixture.handler(async (event) => {
		if (failsOn(event.deliveryCount)) throw new Error("handler fails");
	});
	app.topic(fixture.topic, {
		retention: Retention.untilAcknowledged({ maxAgeMs: MIN_RETENTION_AGE_MS }),
	});
	app.on(fixture.topic, "charge", handler, { leaseMs: MIN_LEASE_MS });
	await app.start();

	return { app, probe, handler };
}

function settledOrRetried({ probe, handler }: AgedSubscription): boolean {
	return (
		probe.parkedCalls.length > 0 ||
		probe.handledCalls.length > 0 ||
		probe.ackFailedCalls.length > 0 ||
		handler.events.items.length > 1
	);
}

function outcomeOf({ probe, handler }: AgedSubscription) {
	return {
		runs: handler.events.items.map((event) => event.deliveryCount),
		handled: probe.handledCalls.length,
		parked: probe.parkedCalls.map((call) => call.cause),
	};
}

export const retentionDeadlineCases = {
	"parks a failing delivery as retention-deadline when its message is too close to its topic's age for a retry":
		async (fixture: ContractFixture) => {
			const clock = new ShiftedClock();
			const aged = await agedSubscription(fixture, {
				clock,
				failsOn: () => true,
			});
			clock.shift(NEAR_AGE_MS);

			await aged.app.emit(fixture.topic, 1);
			await fixture.poll(
				"the delivery settles or is retried",
				() => settledOrRetried(aged),
				{
					afterMs: latestRetryStartMs({
						failedAttempt: 1,
						retryLatenessMs: fixture.retryLatenessMs,
					}),
				},
			);

			assertClaim({
				claim:
					"the handler runs once, then the delivery parks as retention-deadline",
				actual: outcomeOf(aged),
				expected: { runs: [1], handled: 0, parked: ["retention-deadline"] },
			});
		},

	"acknowledges a delivery whose handler succeeds when its message is close to its topic's age":
		async (fixture: ContractFixture) => {
			const clock = new ShiftedClock();
			const aged = await agedSubscription(fixture, {
				clock,
				failsOn: () => false,
			});
			clock.shift(NEAR_AGE_MS);

			await aged.app.emit(fixture.topic, 1);
			await fixture.poll(
				"the delivery settles or is retried",
				() => settledOrRetried(aged),
				{
					afterMs: latestRetryStartMs({
						failedAttempt: 1,
						retryLatenessMs: fixture.retryLatenessMs,
					}),
				},
			);

			assertClaim({
				claim: "the handler runs once and its delivery is acknowledged",
				actual: outcomeOf(aged),
				expected: { runs: [1], handled: 1, parked: [] },
			});
		},

	"retries a failing delivery its topic's age leaves time for, measured on the server's clock while the instance's clock runs ahead":
		async (fixture: ContractFixture) => {
			const aged = await agedSubscription(fixture, {
				clock: new ShiftedClock(NEAR_AGE_MS),
				failsOn: (deliveryCount) => deliveryCount === 1,
			});

			await aged.app.emit(fixture.topic, 1);
			await fixture.poll(
				"the delivery is parked or its retry acknowledged",
				() =>
					aged.probe.parkedCalls.length > 0 ||
					aged.probe.handledCalls.length > 0,
				{
					afterMs: latestRetryStartMs({
						failedAttempt: 1,
						retryLatenessMs: fixture.retryLatenessMs,
					}),
				},
			);

			assertClaim({
				claim:
					"the failed delivery is retried and its retry acknowledged, not parked",
				actual: outcomeOf(aged),
				expected: { runs: [1, 2], handled: 1, parked: [] },
			});
		},
	"retries a failing redriven delivery whatever its topic's age, since its redrive route has none":
		async (fixture: ContractFixture) => {
			const clock = new ShiftedClock();
			const aged = await agedSubscription(fixture, {
				clock,
				failsOn: (deliveryCount) => deliveryCount === 1,
			});
			clock.shift(NEAR_AGE_MS);
			await aged.app.emit(fixture.topic, 1);
			await fixture.poll(
				"the delivery parks as retention-deadline",
				() => aged.probe.parkedCalls.length > 0,
			);

			await aged.app.redrive(fixture.topic, "charge", { limit: 10 });
			await fixture.poll(
				"the redriven delivery is parked or its retry acknowledged",
				() =>
					aged.probe.parkedCalls.length > 1 ||
					aged.probe.handledCalls.length > 0,
				{
					afterMs: latestRetryStartMs({
						failedAttempt: 1,
						retryLatenessMs: fixture.retryLatenessMs,
					}),
				},
			);

			assertClaim({
				claim:
					"the redriven delivery is retried and its retry acknowledged, not parked again",
				actual: outcomeOf(aged),
				expected: {
					runs: [1, 1, 2],
					handled: 1,
					parked: ["retention-deadline"],
				},
			});
		},
};
