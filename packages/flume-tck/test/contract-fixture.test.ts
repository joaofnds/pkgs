import { afterEach, describe, expect, it } from "bun:test";
import {
	Broker,
	CloseIncompleteError,
	EntryReplacement,
	SystemClock,
	SystemRandom,
	TopologyEntryAddress,
	TopologyStore,
} from "@joaofnds/flume";
import { FakeBroker, FakeClock, FakeServer } from "@joaofnds/flume/testing";
import { ConditionUnmetError } from "@joaofnds/flume-test-support";
import { ContractFixture } from "../src/contract-fixture";
import { TopologyAlteredBroker } from "../src/topology-altered-broker";
import { TopologyStoreDecorator } from "../src/topology-store-decorator";
import { ConditionWait } from "../src/wait";
import { fakeBrokerServer } from "./fake-broker-server";
import { rejectionOf } from "./rejection-of";

const DELIVERY_TIMEOUT_MS = 1_000;

type SetUp = (broker: FakeBroker) => Broker;

/** Sets up each broker the fixture connects with the next of `setUps`, in the order it connects them. */
function fixtureOn(clock: FakeClock, ...setUps: SetUp[]): ContractFixture {
	let connected = 0;

	return new ContractFixture({
		server: fakeBrokerServer(
			(healthy) => {
				const broker = setUps[connected](healthy);
				connected += 1;
				return broker;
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
		return broker;
	};
}

function failingClosesWith(error: unknown): SetUp {
	return (broker) => {
		broker.failClosesWith(error);
		return broker;
	};
}

class RefusedReplacements extends TopologyStoreDecorator {
	constructor(
		inner: TopologyStore,
		private readonly refusal: unknown,
	) {
		super(inner);
	}

	override replaceEntry(
		_address: TopologyEntryAddress,
		_replacement: EntryReplacement,
	): Promise<boolean> {
		return Promise.reject(this.refusal);
	}
}

function refusingReplacementsWith(refusal: unknown): SetUp {
	return (broker) =>
		new TopologyAlteredBroker(
			broker,
			(store) => new RefusedReplacements(store, refusal),
		);
}

const healthy: SetUp = (broker) => broker;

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

describe("ContractFixture", () => {
	describe("when a read it repeats until a condition holds fails", () => {
		it("ends the wait with that failure, before the wait's time runs out", async () => {
			const clock = new FakeClock();
			const fixture = fixtureOn(clock);
			const failure = new Error("the stream is gone");
			let reads = 0;

			const ending = rejectionOf(
				fixture.poll("the read holds", async () => {
					reads += 1;
					if (reads > 1) throw failure;
					return false;
				}),
			);
			await nextTurn();
			clock.advance(10);

			expect(await ending).toBe(failure);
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
				failingClosesWith(refusal),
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

	describe("when a write it makes through its concurrent brokers fails", () => {
		let fixture: ContractFixture;

		afterEach(() => fixture.close());

		it("rejects with that write's failure", async () => {
			const refusal = new Error("the entry refuses the replacement");
			fixture = fixtureOn(
				new FakeClock(),
				healthy,
				healthy,
				refusingReplacementsWith(refusal),
				healthy,
			);
			const app = fixture.instance();
			app.topic(fixture.topic);
			await app.start();

			const replacing = await rejectionOf(
				fixture.replaceTopicEntryConcurrently(2),
			);

			expect(replacing).toBe(refusal);
		});
	});
});

function nextTurn(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}
