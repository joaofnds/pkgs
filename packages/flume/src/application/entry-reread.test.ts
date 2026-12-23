import { beforeEach, describe, expect, it } from "bun:test";
import { DEFAULT_RETENTION_AGE_MS } from "../domain/retention";
import { elapse } from "../test-support/elapse";
import { nextTurn } from "../test-support/event-loop-turn";
import { fakeInstance } from "../test-support/fake-instance";
import { GatedTopologyStore } from "../test-support/gated-topology-store";
import { ordersOwnedBy } from "../test-support/orders-owned-by";
import { ordersSubscription } from "../test-support/orders-subscription";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { DECLARATION_REREAD_PERIOD_MS } from "./declaration-reread-period";
import { Declarer } from "./declarer";
import { EntryReread } from "./entry-reread";
import { TopologyObservation } from "./topology-observation";
import { TopologyObserver } from "./topology-observer";

const maxAttemptsDrift = {
	topic: "orders",
	namespace: "billing",
	subscription: "charge",
	field: "maxAttempts",
	declared: 7,
	actual: 3,
};

describe(EntryReread, () => {
	let clock: FakeClock;
	let store: GatedTopologyStore;
	let reads: TopologyObservation[];
	let reread: EntryReread;

	beforeEach(async () => {
		clock = new FakeClock();

		const server = new FakeServer();

		store = new GatedTopologyStore(server, fakeInstance(clock));
		await new Declarer(store).declare({
			...ordersOwnedBy("billing", DEFAULT_RETENTION_AGE_MS),
			subscriptions: [ordersSubscription("charge", { maxAttempts: 3 })],
		});
		reads = [];
		reread = new EntryReread({
			clock,
			random: new FakeRandom(),
			observer: new TopologyObserver(store),
			declaration: () => ({
				topics: [],
				subscriptions: [ordersSubscription("charge", { maxAttempts: 7 })],
			}),
			emitted: () => [],
			read: (observation) => {
				reads.push(observation);
			},
		});
	});

	it("hands over what the record holds differently each period", async () => {
		reread.start();

		await elapse(clock, DECLARATION_REREAD_PERIOD_MS);
		await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

		expect(reads.map(({ drift }) => drift)).toEqual([
			[maxAttemptsDrift],
			[maxAttemptsDrift],
		]);
	});

	it("re-reads within the last fifth of a period, so instances started together do not read together", async () => {
		reread.start();

		await elapse(clock, 0.9 * DECLARATION_REREAD_PERIOD_MS - 1);
		const early = reads.length;
		await elapse(clock, 1);

		expect({ early, read: reads.length }).toEqual({ early: 0, read: 1 });
	});

	describe("when an entry cannot be read", () => {
		const reset = new Error("connection reset");

		beforeEach(async () => {
			reread.start();
			store.failNextRead(reset);

			await elapse(clock, DECLARATION_REREAD_PERIOD_MS);
		});

		it("hands it over with its error", () => {
			expect(reads).toEqual([
				expect.objectContaining({
					drift: [],
					unread: [
						expect.objectContaining({
							source: {
								topic: "orders",
								namespace: "billing",
								subscription: "charge",
							},
							cause: reset,
						}),
					],
				}),
			]);
		});

		it("re-reads it again the next period", async () => {
			await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

			expect(reads[1]).toMatchObject({ drift: [maxAttemptsDrift], unread: [] });
		});
	});

	describe("when stopped", () => {
		it("leaves no re-read pending", () => {
			reread.start();

			reread.stop();

			expect(clock.pendingTimers).toBe(0);
		});
	});

	describe("when stopped during a re-read", () => {
		it("schedules no further re-read", async () => {
			reread.start();
			store.hold();
			clock.advance(DECLARATION_REREAD_PERIOD_MS);

			reread.stop();
			store.release();
			await nextTurn();

			expect(clock.pendingTimers).toBe(0);
		});

		it("hands over nothing the re-read finds after the stop", async () => {
			reread.start();
			store.hold();
			clock.advance(DECLARATION_REREAD_PERIOD_MS);
			store.failNextRead(new Error("connection closed"));

			reread.stop();
			store.release();
			await nextTurn();

			expect(reads).toEqual([]);
		});
	});
});
