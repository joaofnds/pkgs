import {
	DEFAULT_MAX_ATTEMPTS,
	MIN_LEASE_MS,
	RetryPolicy,
	SystemClock,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { Collector } from "../collector";
import { ContractFixture } from "../contract-fixture";
import { earliestRetryStartMs, latestRetryStartMs } from "../retry-curve";

const MEASUREMENT_MARGIN_MS = 500;
const RECORDED_ATTEMPTS = 5;
const DECLARED_ATTEMPTS = 3;

interface Run {
	readonly deliveryCount: number;
	readonly startedAtMs: number;
}

interface RetryStart {
	readonly failedAttempt: number;
	readonly afterMs: number;
	readonly earliestMs: number;
	readonly latestMs: number;
}

function retryStarts(
	runs: readonly Run[],
	retryLatenessMs: number,
): RetryStart[] {
	return runs.slice(1).map((run, index) => {
		const failedAttempt = runs[index].deliveryCount;

		return {
			failedAttempt,
			afterMs: run.startedAtMs - runs[index].startedAtMs,
			earliestMs: earliestRetryStartMs(failedAttempt),
			latestMs:
				latestRetryStartMs(failedAttempt, retryLatenessMs) +
				MEASUREMENT_MARGIN_MS,
		};
	});
}

async function failingEveryRun(
	fixture: ContractFixture,
): Promise<{ runs: Collector<Run>; probe: FakeProbe }> {
	const clock = new SystemClock();
	const runs = fixture.collector<Run>();
	const probe = new FakeProbe();
	const app = fixture.instance({ probe });
	app.topic(fixture.topic);
	app.on(
		fixture.topic,
		"charge",
		{
			async handle(event) {
				runs.add({
					deliveryCount: event.deliveryCount,
					startedAtMs: clock.monotonicNow(),
				});
				throw new Error("handler fails on every run");
			},
		},
		{ leaseMs: MIN_LEASE_MS },
	);
	await app.start();

	await app.emit(fixture.topic, 1);
	await fixture.until(
		"the handler runs on every attempt",
		() => runs.items.length === DEFAULT_MAX_ATTEMPTS,
		{ afterMs: retryBudgetMs(DEFAULT_MAX_ATTEMPTS, fixture.retryLatenessMs) },
	);
	return { runs, probe };
}

function retryBudgetMs(attempts: number, retryLatenessMs: number): number {
	let budgetMs = 0;
	for (let attempt = 1; attempt < attempts; attempt++)
		budgetMs += latestRetryStartMs(attempt, retryLatenessMs);

	return budgetMs;
}

export const retryCases = {
	"runs a delivery whose handler always fails on each of its attempts, then parks it as exhausted":
		async (fixture: ContractFixture) => {
			const { runs, probe } = await failingEveryRun(fixture);

			await fixture.poll(
				"the delivery is parked",
				() => probe.parkedCalls.length > 0,
			);

			assertClaim({
				claim:
					"the handler runs once per attempt, then the delivery parks as exhausted",
				actual: {
					runs: runs.items.map((run) => run.deliveryCount),
					parked: probe.parkedCalls.map((call) => call.cause),
				},
				expected: { runs: [1, 2, 3, 4, 5], parked: ["exhausted"] },
			});
		},

	"runs a failing delivery for the maximum attempts its record holds rather than the ones its instance declares, and reports the difference as drift":
		async (fixture: ContractFixture) => {
			const earlier = fixture.instance();
			earlier.topic(fixture.topic);
			earlier.on(fixture.topic, "charge", fixture.handler(), {
				leaseMs: MIN_LEASE_MS,
				retry: new RetryPolicy({ maxAttempts: RECORDED_ATTEMPTS }),
			});
			await earlier.declare();
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			const handler = fixture.handler(async () => {
				throw new Error("handler fails on every run");
			});
			app.topic(fixture.topic);
			app.on(fixture.topic, "charge", handler, {
				leaseMs: MIN_LEASE_MS,
				retry: new RetryPolicy({ maxAttempts: DECLARED_ATTEMPTS }),
			});
			await app.start();

			await app.emit(fixture.topic, 1);
			await fixture.poll(
				"the delivery is parked",
				() => probe.parkedCalls.length > 0,
				{
					afterMs: retryBudgetMs(RECORDED_ATTEMPTS, fixture.retryLatenessMs),
				},
			);

			assertClaim({
				claim:
					"the handler runs once per attempt the record allows, the delivery parks as exhausted on the last, and the instance reports the maximum attempts it declares differently",
				actual: {
					runs: handler.events.items.map((event) => event.deliveryCount),
					parked: probe.parkedCalls.map((call) => [
						call.cause,
						call.msg.deliveryCount,
					]),
					drift: probe.topologyDrifts.map(({ field, declared, actual }) => [
						field,
						declared,
						actual,
					]),
				},
				expected: {
					runs: [1, 2, 3, 4, 5],
					parked: [["exhausted", RECORDED_ATTEMPTS]],
					drift: [["maxAttempts", DECLARED_ATTEMPTS, RECORDED_ATTEMPTS]],
				},
			});
		},

	"starts each retry of a failing delivery inside the retry curve's bound":
		async (fixture: ContractFixture) => {
			const { runs } = await failingEveryRun(fixture);

			const starts = retryStarts(runs.items, fixture.retryLatenessMs);

			assertClaim({
				claim:
					"each retry starts no earlier than its jittered delay allows and no later than its delay plus the adapter's lateness",
				actual: starts.filter(
					(start) =>
						start.afterMs < start.earliestMs || start.afterMs > start.latestMs,
				),
				expected: [],
			});
		},
};
