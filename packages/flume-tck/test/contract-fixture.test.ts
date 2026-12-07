import { afterEach, describe, expect, it } from "bun:test";
import {
	CloseIncompleteError,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import { FakeBroker, FakeClock, FakeServer } from "@joaofnds/flume/testing";
import { ConditionTimeoutError } from "../src/condition-timeout-error";
import { ContractFixture } from "../src/contract-fixture";
import { ConditionWait } from "../src/wait";
import { fakeBrokerServer } from "./fake-broker-server";
import { rejectionOf } from "./rejection-of";

const DELIVERY_TIMEOUT_MS = 1_000;

type SetUp = (broker: FakeBroker) => void;

/** Sets up each broker the fixture connects with the next of `setUps`, in the order it connects them. */
function fixtureOn(clock: FakeClock, ...setUps: SetUp[]): ContractFixture {
	let connected = 0;

	return new ContractFixture({
		server: fakeBrokerServer(
			(healthy) => {
				setUps[connected](healthy);
				connected += 1;
				return healthy;
			},
			new FakeServer({ clock: new SystemClock() }),
		),
		wait: new ConditionWait(clock, DELIVERY_TIMEOUT_MS),
		random: new SystemRandom(),
		retryLatenessMs: 0,
		gapCountBound: "exact",
		capsTopicBytes: true,
	});
}

function holding(held: PromiseWithResolvers<FakeBroker>): SetUp {
	return (broker) => {
		broker.holdCloses();
		held.resolve(broker);
	};
}

const healthy: SetUp = () => {};

const closeEndedByTheDeliveryTimeout: CloseIncompleteError =
	expect.objectContaining({
		constructor: CloseIncompleteError,
		outstanding: ["fake connection"],
		cause: new ConditionTimeoutError(
			"the direct broker closes",
			DELIVERY_TIMEOUT_MS,
		),
	});

describe("ContractFixture", () => {
	describe("when a read it repeats until a condition holds fails", () => {
		it("ends the wait with that failure, before the wait's time runs out", async () => {
			const fixture = fixtureOn(new FakeClock());
			const failure = new Error("the stream is gone");
			let reads = 0;

			const ended = await rejectionOf(
				fixture.readUntil("the read holds", async () => {
					reads += 1;
					if (reads > 1) throw failure;
					return false;
				}),
			);

			expect(ended).toBe(failure);
		});
	});

	describe("when its direct broker does not finish closing", () => {
		it("ends the close once the delivery timeout passes, and reports it", async () => {
			const clock = new FakeClock();
			const held = Promise.withResolvers<FakeBroker>();
			const fixture = fixtureOn(clock, holding(held));
			await fixture.publish(new Uint8Array([1]));

			const closing = rejectionOf(fixture.close());
			await (await held.promise).untilCloseHeld();
			clock.advance(DELIVERY_TIMEOUT_MS);

			expect(await closing).toEqual(
				expect.objectContaining({
					constructor: AggregateError,
					errors: [closeEndedByTheDeliveryTimeout],
				}),
			);
		});
	});

	describe("when one of the brokers it writes through concurrently fails to close", () => {
		let fixture: ContractFixture;

		afterEach(() => fixture.close());

		it("still ends the others' closes, and reports every failure", async () => {
			const clock = new FakeClock();
			const refusal = new Error("the connection refuses to close");
			const held = Promise.withResolvers<FakeBroker>();
			fixture = fixtureOn(
				clock,
				healthy,
				healthy,
				(writer) => writer.failClosesWith(refusal),
				holding(held),
			);
			const app = fixture.instance();
			app.topic(fixture.topic);
			await app.start();

			const replacing = rejectionOf(fixture.replaceTopicEntryConcurrently(2));
			await (await held.promise).untilCloseHeld();
			clock.advance(DELIVERY_TIMEOUT_MS);

			expect(await replacing).toEqual(
				expect.objectContaining({
					constructor: AggregateError,
					errors: [refusal, closeEndedByTheDeliveryTimeout],
				}),
			);
		});
	});
});
