import { PermanentFailure, RetryPolicy } from "@joaofnds/flume";
import { FakeProbe, MIN_LEASE_MS } from "@joaofnds/flume/testing";
import { assertClaim } from "../assert-claim";
import { ContractFixture } from "../contract-fixture";

export const parkRefusalCases = {
	"reports a refused park and leaves its delivery pending, then parks it on a later delivery once parking writes succeed":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			const holding = fixture.gate();
			const handler = fixture.handler(async (event) => {
				if (event.deliveryCount === 1) await holding.passed;
				throw new PermanentFailure("the order cannot be charged");
			});
			app.topic(fixture.topic);
			app.on(fixture.topic, "charge", handler, { leaseMs: MIN_LEASE_MS });
			await app.start();

			await app.emit(fixture.topic, 1);
			await fixture.until(
				"the handler holds the delivery",
				() => handler.events.items.length === 1,
			);
			const allowParking = await fixture.refuseParkingWrites("charge");
			holding.open();
			await fixture.poll(
				"the park is refused",
				() => probe.parkFailedCalls.length > 0,
			);
			await allowParking();
			await fixture.poll(
				"the delivery is parked",
				() => probe.parkedCalls.length > 0,
				{ afterMs: MIN_LEASE_MS + fixture.retryLatenessMs },
			);

			assertClaim({
				claim:
					"the refused park leaves the delivery pending, and its next delivery parks it",
				actual: {
					runs: handler.events.items.map((event) => event.deliveryCount),
					parkFailed: probe.parkFailedCalls.map(
						(call) => call.msg.deliveryCount,
					),
					parked: probe.parkedCalls.map((call) => [
						call.cause,
						call.msg.deliveryCount,
					]),
				},
				expected: {
					runs: [1, 2],
					parkFailed: [1],
					parked: [["permanent-failure", 2]],
				},
			});
		},
	"keeps a delivery past its attempts pending while its parks are refused, refusing its park on every delivery, and parks it as delivery-limit once parking writes succeed":
		async (fixture: ContractFixture) => {
			const probe = new FakeProbe();
			const app = fixture.instance({ probe });
			const holding = fixture.gate();
			const handler = fixture.handler(async () => {
				await holding.passed;
				throw new Error("charge declined");
			});
			app.topic(fixture.topic);
			app.on(fixture.topic, "charge", handler, {
				leaseMs: MIN_LEASE_MS,
				retry: new RetryPolicy({ maxAttempts: 1 }),
			});
			await app.start();

			await app.emit(fixture.topic, 1);
			await fixture.until(
				"the handler holds the delivery",
				() => handler.events.items.length === 1,
			);
			const allowParking = await fixture.refuseParkingWrites("charge");
			holding.open();
			await fixture.poll(
				"the park is refused on three deliveries",
				() => probe.parkFailedCalls.length >= 3,
				{ afterMs: 2 * (MIN_LEASE_MS + fixture.retryLatenessMs) },
			);
			await allowParking();
			await fixture.poll(
				"the delivery is parked",
				() => probe.parkedCalls.length > 0,
				{ afterMs: MIN_LEASE_MS + fixture.retryLatenessMs },
			);

			const refusals = probe.parkFailedCalls.length;

			assertClaim({
				claim:
					"a delivery whose park is refused stays pending and comes back once a lease, runs no more than its attempts, and parks once parking writes succeed",
				actual: {
					runs: handler.events.items.map((event) => event.deliveryCount),
					parkFailed: probe.parkFailedCalls.map(
						(call) => call.msg.deliveryCount,
					),
					parked: probe.parkedCalls.map((call) => [
						call.cause,
						call.msg.deliveryCount,
					]),
				},
				expected: {
					runs: [1],
					parkFailed: Array.from({ length: refusals }, (_, i) => i + 1),
					parked: [["delivery-limit", refusals + 1]],
				},
			});
		},
};
