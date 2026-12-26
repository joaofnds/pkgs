import { afterEach, describe, expect, it } from "bun:test";

import { CloseIncompleteError } from "@joaofnds/flume";
import {
	ConditionUnmetError,
	nextTurn,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import { FakeBroker, FakeClock } from "@joaofnds/flume/testing";

import { ContractFixture } from "../src/contract-fixture";
import { failingClosesWith } from "./failing-closes-with";
import { failingFromSecondRead } from "./failing-from-second-read";
import { fixtureOn } from "./fixture-on";
import { healthyBroker } from "./healthy-broker";
import { holdingItsClose } from "./holding-its-close";
import { holdingItsConnect } from "./holding-its-connect";
import { refusingReplacementsWith } from "./refusing-replacements-with";

const DELIVERY_TIMEOUT_MS = 1_000;
const POLL_INTERVAL_MS = 10;

const closeEndedByTheDeliveryTimeout: CloseIncompleteError =
	expect.objectContaining({
		constructor: CloseIncompleteError,
		outstanding: ["fake connection"],
		cause: expect.objectContaining({
			constructor: ConditionUnmetError,
			condition: "the direct broker closes",
			withinMs: DELIVERY_TIMEOUT_MS,
		}),
	});

describe(ContractFixture, () => {
	describe("when a read it repeats until a condition holds fails", () => {
		it("ends the wait with that failure, before the wait's time runs out", async () => {
			const clock = new FakeClock();
			const fixture = fixtureOn(clock);
			const failure = new Error("the stream is gone");

			const ending = rejectionOf(
				fixture.poll("the read holds", failingFromSecondRead(failure)),
			);
			await nextTurn();
			clock.advance(POLL_INTERVAL_MS);

			expect(await ending).toBe(failure);
		});
	});

	describe("when its direct broker does not finish connecting", () => {
		it("ends the connect once the delivery timeout passes", async () => {
			const clock = new FakeClock();
			const fixture = fixtureOn(clock, holdingItsConnect);

			const publishing = rejectionOf(
				fixture.resources.publish(new Uint8Array([1])),
			);
			await nextTurn();
			clock.advance(DELIVERY_TIMEOUT_MS);

			expect(await publishing).toEqual(
				expect.objectContaining({
					constructor: ConditionUnmetError,
					condition: "a direct broker connects",
					withinMs: DELIVERY_TIMEOUT_MS,
				}),
			);
		});
	});

	describe("when its direct broker does not finish closing", () => {
		it("ends the close once the delivery timeout passes, and reports it", async () => {
			const clock = new FakeClock();
			const held = Promise.withResolvers<FakeBroker>();
			const fixture = fixtureOn(clock, holdingItsClose(held));
			await fixture.resources.publish(new Uint8Array([1]));

			const closing = rejectionOf(fixture.close());
			const broker = await held.promise;
			await broker.untilCloseHeld();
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
		it("still ends the others' closes, and reports every failure", async () => {
			const clock = new FakeClock();
			const refusal = new Error("the connection refuses to close");
			const held = Promise.withResolvers<FakeBroker>();
			const fixture = fixtureOn(
				clock,
				healthyBroker,
				healthyBroker,
				failingClosesWith(refusal),
				holdingItsClose(held),
			);
			const app = fixture.instance();
			app.topic(fixture.topic);
			await app.start();

			await fixture.records.replaceTopicConcurrently(2);

			const closing = rejectionOf(fixture.close());
			const broker = await held.promise;
			await broker.untilCloseHeld();
			clock.advance(DELIVERY_TIMEOUT_MS);

			expect(await closing).toEqual(
				expect.objectContaining({
					constructor: AggregateError,
					errors: [refusal, closeEndedByTheDeliveryTimeout],
				}),
			);
		});
	});

	describe("when a write it makes through its concurrent brokers fails", () => {
		let fixture: ContractFixture;

		afterEach(() => fixture.close());

		it("rejects with that write's failure", async () => {
			const refusal = new Error("the entry refuses the replacement");
			fixture = fixtureOn(
				new FakeClock(),
				healthyBroker,
				healthyBroker,
				refusingReplacementsWith(refusal),
				healthyBroker,
			);
			const app = fixture.instance();
			app.topic(fixture.topic);
			await app.start();

			const replacing = await rejectionOf(
				fixture.records.replaceTopicConcurrently(2),
			);

			expect(replacing).toBe(refusal);
		});
	});
});
