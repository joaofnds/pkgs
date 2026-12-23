import {
	Clock,
	Flume,
	PermanentFailure,
	RetryPolicy,
	SystemClock,
} from "@joaofnds/flume";
import {
	DEFAULT_MAX_ATTEMPTS,
	FakeProbe,
	MIN_LEASE_MS,
} from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { CollectingHandler } from "../collecting-handler";
import { Collector } from "../collector";
import { ContractFixture } from "../contract-fixture";
import { listed } from "../listed";
import { ParkHold } from "../park-hold";
import {
	earliestRetryStartMs,
	latestRetryStartMs,
	nominalRetryDelayMs,
} from "../retry-curve";

const MEASUREMENT_MARGIN_MS = 500;
const RECORDED_ATTEMPTS = 5;
const DECLARED_ATTEMPTS = 3;
const HELD_PARK_ATTEMPTS = 2;
const CRASHING_ATTEMPTS = 2;

interface Run {
	readonly deliveryCount: number;
	readonly startedAtMs: number;
}

interface EventRun extends Run {
	readonly eventId: string;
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
				latestRetryStartMs({ failedAttempt, retryLatenessMs }) +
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
		{
			afterMs: retryBudgetMs({
				attempts: DEFAULT_MAX_ATTEMPTS,
				retryLatenessMs: fixture.retryLatenessMs,
			}),
		},
	);

	return { runs, probe };
}

function retryBudgetMs({
	attempts,
	retryLatenessMs,
}: {
	readonly attempts: number;
	readonly retryLatenessMs: number;
}): number {
	let budgetMs = 0;

	for (let failedAttempt = 1; failedAttempt < attempts; failedAttempt++)
		budgetMs += latestRetryStartMs({ failedAttempt, retryLatenessMs });

	return budgetMs;
}

interface HeldParkInstance {
	readonly app: Flume;
	readonly runs: Collector<EventRun>;
	readonly parks: ParkHold;
	readonly probe: FakeProbe;
}

async function oneSlotHoldingParks(
	fixture: ContractFixture,
	clock: Clock,
): Promise<HeldParkInstance> {
	const runs = fixture.collector<EventRun>();
	const parks = fixture.parkHold();
	const probe = new FakeProbe();
	const app = fixture.instance({ parks, probe });

	app.topic(fixture.topic);
	app.on(
		fixture.topic,
		"charge",
		{
			async handle(event) {
				runs.add({
					eventId: event.id,
					deliveryCount: event.deliveryCount,
					startedAtMs: clock.monotonicNow(),
				});
				if (event.id === "order-parked")
					throw new PermanentFailure("the order cannot be charged");

				throw new Error("charge declined");
			},
		},
		{
			leaseMs: MIN_LEASE_MS,
			slots: 1,
			retry: new RetryPolicy({ maxAttempts: HELD_PARK_ATTEMPTS }),
		},
	);
	await app.start();

	return { app, runs, parks, probe };
}

async function stalledOnEveryRun(
	fixture: ContractFixture,
	handler: CollectingHandler,
	probe = new FakeProbe(),
): Promise<Flume> {
	const app = fixture.instance({ pause: fixture.pause(), probe });

	app.topic(fixture.topic);
	app.on(fixture.topic, "charge", handler, {
		leaseMs: MIN_LEASE_MS,
		slots: 1,
		retry: new RetryPolicy({ maxAttempts: CRASHING_ATTEMPTS }),
	});
	await app.start();

	return app;
}

interface LostDeliveryOutcome {
	readonly runs: readonly number[];
	readonly parked: readonly unknown[];
}

async function parkedAfterALostDelivery(
	fixture: ContractFixture,
	maxAttempts: number,
): Promise<LostDeliveryOutcome> {
	const probe = new FakeProbe();
	const { app, readAgainWithinMs } = await fixture.instanceLosingADelivery(
		"charge",
		{ probe },
	);
	const handler = fixture.handler(async () => {
		throw new Error("charge declined");
	});

	app.topic(fixture.topic);
	app.on(fixture.topic, "charge", handler, {
		leaseMs: MIN_LEASE_MS,
		retry: new RetryPolicy({ maxAttempts }),
	});
	await app.start();

	await app.emit(fixture.topic, 1, { id: "order-1" });
	await fixture.poll(
		"the delivery is parked",
		() => probe.parkedCalls.length > 0,
		{ afterMs: MIN_LEASE_MS + readAgainWithinMs + fixture.retryLatenessMs },
	);
	const parked = await app.parked(fixture.topic, "charge", { limit: 100 });

	return {
		runs: handler.events.items.map((event) => event.deliveryCount),
		parked: parked.map(listed),
	};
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
					afterMs: retryBudgetMs({
						attempts: RECORDED_ATTEMPTS,
						retryLatenessMs: fixture.retryLatenessMs,
					}),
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

	"runs each delivery within its maximum attempts while a park holds the subscription's only slot, and parks none it did not run":
		async (fixture: ContractFixture) => {
			const clock = new SystemClock();
			const { app, runs, parks, probe } = await oneSlotHoldingParks(
				fixture,
				clock,
			);

			await app.emit(fixture.topic, 1, { id: "order-retried" });
			await fixture.until(
				"the retried event runs its first attempt",
				() => runs.items.length === 1,
			);
			const retryDueMs =
				runs.items[0].startedAtMs +
				nominalRetryDelayMs(1) +
				MEASUREMENT_MARGIN_MS;
			await app.emit(fixture.topic, 2, { id: "order-parked" });
			await fixture.until(
				"a park holds the only slot",
				() => parks.held.items.length === 1,
			);
			await fixture.poll(
				"the retried event's retry falls due while the park holds the slot",
				() => clock.monotonicNow() >= retryDueMs,
				{ afterMs: nominalRetryDelayMs(1) + MEASUREMENT_MARGIN_MS },
			);
			parks.release();
			await fixture.poll(
				"both events are parked",
				() => probe.parkedCalls.length === 2,
				{
					afterMs: latestRetryStartMs({
						failedAttempt: 1,
						retryLatenessMs: fixture.retryLatenessMs,
					}),
				},
			);
			const parked = await app.parked(fixture.topic, "charge", { limit: 100 });

			assertClaim({
				claim:
					"the retry that fell due behind the held park runs at its next attempt once the slot frees, and each event parks only after its handler ran",
				actual: {
					runs: runs.items.map((run) => [run.eventId, run.deliveryCount]),
					parked: parked.map(listed),
				},
				expected: {
					runs: [
						["order-retried", 1],
						["order-parked", 1],
						["order-retried", HELD_PARK_ATTEMPTS],
					],
					parked: [
						["order-parked", "permanent-failure", 1],
						["order-retried", "exhausted", HELD_PARK_ATTEMPTS],
					],
				},
			});
		},

	"parks a delivery whose handler crashes its instance on every run as delivery-limit once its count passes the maximum attempts, without running it again":
		async (fixture: ContractFixture) => {
			const crashed = fixture.gate();
			const handler = fixture.handler(() => crashed.passed);
			const first = await stalledOnEveryRun(fixture, handler);
			const leaseEndsMs = MIN_LEASE_MS + fixture.retryLatenessMs;

			await first.emit(fixture.topic, 1, { id: "order-1" });
			await fixture.until(
				"the first instance runs the delivery and stops answering",
				() => handler.events.items.length === 1,
			);
			await stalledOnEveryRun(fixture, handler);
			await fixture.until(
				"a second instance claims the delivery once its lease ends and stops answering",
				() => handler.events.items.length === CRASHING_ATTEMPTS,
				{ afterMs: leaseEndsMs },
			);
			const probe = new FakeProbe();
			const last = await stalledOnEveryRun(fixture, handler, probe);
			await fixture.poll(
				"the delivery is parked",
				() => probe.parkedCalls.length > 0,
				{ afterMs: leaseEndsMs },
			);
			const parked = await last.parked(fixture.topic, "charge", { limit: 100 });

			assertClaim({
				claim:
					"the handler runs once per attempt, and the delivery past the limit parks as delivery-limit without running",
				actual: {
					runs: handler.events.items.map((event) => event.deliveryCount),
					parked: parked.map(listed),
				},
				expected: {
					runs: [1, CRASHING_ATTEMPTS],
					parked: [["order-1", "delivery-limit", CRASHING_ATTEMPTS + 1]],
				},
			});
		},

	"parks a delivery lost in transit on its last attempt as delivery-limit, without running it":
		async (fixture: ContractFixture) => {
			const outcome = await parkedAfterALostDelivery(fixture, 1);

			assertClaim({
				claim:
					"the lost attempt counts, so the delivery read again past its only attempt parks as delivery-limit with its count and never runs",
				actual: outcome,
				expected: { runs: [], parked: [["order-1", "delivery-limit", 2]] },
			});
		},

	"parks a delivery lost in transit as exhausted when its handler fails at its last count, after fewer runs than its maximum attempts":
		async (fixture: ContractFixture) => {
			const outcome = await parkedAfterALostDelivery(fixture, 2);

			assertClaim({
				claim:
					"the lost attempt counts, so the handler runs only at the last count and the delivery parks as exhausted with that count",
				actual: outcome,
				expected: { runs: [2], parked: [["order-1", "exhausted", 2]] },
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
