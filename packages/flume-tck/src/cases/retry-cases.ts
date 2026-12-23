import { RetryPolicy, SystemClock } from "@joaofnds/flume";
import { FakeProbe, MIN_LEASE_MS } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";
import { declinesOneFailsRest } from "../handlers/declines-one-fails-rest";
import { fails } from "../handlers/fails";
import { listed } from "../readings/listed";
import { parksOf } from "../readings/parks-of";
import { MEASUREMENT_MARGIN_MS, retryStarts } from "../readings/retry-starts";
import {
	latestRetryStartMs,
	nominalRetryDelayMs,
	retryBudgetMs,
} from "../retry-curve";
import { failingEveryRun } from "../setups/failing-every-run";
import { oneSlotHoldingParks } from "../setups/one-slot-holding-parks";
import { parkedAfterALostDelivery } from "../setups/parked-after-a-lost-delivery";
import { stalledOnEveryRun } from "../setups/stalled-on-every-run";

const RECORDED_ATTEMPTS = 5;
const DECLARED_ATTEMPTS = 3;
const HELD_PARK_ATTEMPTS = 2;
const CRASHING_ATTEMPTS = 2;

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
			earlier.on(
				{ topic: fixture.topic, subscription: "charge" },
				fixture.handler(),
				{
					leaseMs: MIN_LEASE_MS,
					retry: new RetryPolicy({ maxAttempts: RECORDED_ATTEMPTS }),
				},
			);
			await earlier.declare();
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			const handler = fixture.handler(fails);
			app.topic(fixture.topic);
			app.on({ topic: fixture.topic, subscription: "charge" }, handler, {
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
					runs: handler.deliveryCounts,
					parked: parksOf(probe),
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
			const { app, runs, parks, probe } = await oneSlotHoldingParks(fixture, {
				clock,
				maxAttempts: HELD_PARK_ATTEMPTS,
				react: declinesOneFailsRest("order-parked"),
			});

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
			const parked = await app.parked(
				{ topic: fixture.topic, subscription: "charge" },
				{ limit: 100 },
			);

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
			const crashed = fixture.holds.gate();
			const handler = fixture.handler(() => crashed.passed);
			const first = await stalledOnEveryRun(fixture, {
				handler,
				maxAttempts: CRASHING_ATTEMPTS,
			});
			const leaseEndsMs = MIN_LEASE_MS + fixture.retryLatenessMs;

			await first.emit(fixture.topic, 1, { id: "order-1" });
			await fixture.until(
				"the first instance runs the delivery and stops answering",
				() => handler.events.items.length === 1,
			);
			await stalledOnEveryRun(fixture, {
				handler,
				maxAttempts: CRASHING_ATTEMPTS,
			});
			await fixture.until(
				"a second instance claims the delivery once its lease ends and stops answering",
				() => handler.events.items.length === CRASHING_ATTEMPTS,
				{ afterMs: leaseEndsMs },
			);
			const probe = new FakeProbe();
			const last = await stalledOnEveryRun(fixture, {
				handler,
				maxAttempts: CRASHING_ATTEMPTS,
				probe,
			});
			await fixture.poll(
				"the delivery is parked",
				() => probe.parkedCalls.length > 0,
				{ afterMs: leaseEndsMs },
			);
			const parked = await last.parked(
				{ topic: fixture.topic, subscription: "charge" },
				{ limit: 100 },
			);

			assertClaim({
				claim:
					"the handler runs once per attempt, and the delivery past the limit parks as delivery-limit without running",
				actual: {
					runs: handler.deliveryCounts,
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
