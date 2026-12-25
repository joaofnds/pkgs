import { beforeEach, describe, expect, it } from "bun:test";
import { DeliveryMode } from "../domain/delivery-mode";
import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { advanceInSteps } from "../test-support/clock-steps";
import { drainsWhileHeld } from "../test-support/drains-while-held";
import { inTurn } from "../test-support/in-turn";
import { ObservedBroadcast } from "../test-support/observed-broadcast";
import { ordersSubscription } from "../test-support/orders-subscription";
import { recordSubscription } from "../test-support/record-subscription";
import { RecordingRetentionSweep } from "../test-support/recording-retention-sweep";
import { SweepingInstance } from "../test-support/sweeping-instance";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { RetentionSweeper } from "./retention-sweeper";

const MINUTE_MS = 60_000;
const BROADCAST_LEASE_MS = 5_000;
const PERIOD_MS = 4_800;
const FOUR_PERIOD_THRESHOLD_LEASE_MS = (4 * PERIOD_MS) / 3;
const orders = new Topic("orders");
const refunds = new Topic("refunds");

describe(RetentionSweeper, () => {
	let clock: FakeClock;
	let store: RecordingRetentionSweep;
	let server: FakeServer;
	let sweeping: SweepingInstance;

	beforeEach(() => {
		clock = new FakeClock(new Date(1_000_000_000));
		store = new RecordingRetentionSweep();
		server = new FakeServer();
		sweeping = new SweepingInstance({ clock, store, server: server.state });
	});

	describe("observing the broadcast positions of a topic", () => {
		const refreshCache = ordersSubscription("refresh-cache", {
			delivery: DeliveryMode.Broadcast,
			leaseMs: BROADCAST_LEASE_MS,
		});
		let broadcast: ObservedBroadcast;

		beforeEach(() => {
			broadcast = new ObservedBroadcast({
				subscription: refreshCache,
				sweeping,
				store,
				server,
				maxAgeMs: MINUTE_MS,
			});
		});

		it("deletes a position whose mark stays the same across two observations its threshold apart", async () => {
			broadcast.sweepWhile();

			await advanceInSteps(clock, { steps: 5, stepMs: PERIOD_MS });

			expect(store.deletedPositions).toEqual([broadcast.gone]);
		});

		it("judges a position shown again after its delete from the first observation after it", async () => {
			broadcast.sweepWhile();
			await advanceInSteps(clock, { steps: 9, stepMs: PERIOD_MS });
			const beforeItsThreshold = store.deletedPositions.length;

			await advanceInSteps(clock, { steps: 1, stepMs: PERIOD_MS });

			expect({
				beforeItsThreshold,
				atItsThreshold: store.deletedPositions.length,
			}).toEqual({ beforeItsThreshold: 1, atItsThreshold: 2 });
		});

		it("deletes a position at the observation exactly its threshold after the first", async () => {
			broadcast.sweepWhile({
				declaredAs: ordersSubscription("refresh-cache", {
					delivery: DeliveryMode.Broadcast,
					leaseMs: FOUR_PERIOD_THRESHOLD_LEASE_MS,
				}),
			});

			await advanceInSteps(clock, { steps: 5, stepMs: PERIOD_MS });

			expect(store.deletedPositions).toEqual([broadcast.gone]);
		});

		it("judges the positions of each topic it observes apart", async () => {
			broadcast.sweepWhile({
				alsoSweeping: [refunds],
			});

			await advanceInSteps(clock, { steps: 5, stepMs: PERIOD_MS });

			expect(store.deletedPositions).toEqual([broadcast.gone]);
		});

		it("judges each position of a topic by its own activity", async () => {
			const clearCache = ordersSubscription("clear-cache", {
				delivery: DeliveryMode.Broadcast,
				leaseMs: BROADCAST_LEASE_MS,
			});
			recordSubscription(server, clearCache);
			broadcast.sweepWhile({
				stillRead: [
					{ ...broadcast.gone, instanceId: "00000000000000cc" },
					{
						...broadcast.gone,
						subscription: new SubscriptionAddress(clearCache),
					},
				],
			});

			await advanceInSteps(clock, { steps: 5, stepMs: PERIOD_MS });

			expect(store.deletedPositions).toEqual([broadcast.gone]);
		});

		it("deletes nothing before its threshold passes between two observations", async () => {
			broadcast.sweepWhile();

			await advanceInSteps(clock, { steps: 4, stepMs: PERIOD_MS });

			expect(store.deletedPositions).toEqual([]);
		});

		it("deletes a position idle at the second observation exactly as long as since the first", async () => {
			const observedFrom = clock.monotonicNow() + PERIOD_MS;
			broadcast.sweepWhile({
				activity: () => ({
					kind: "idle",
					idleMs: clock.monotonicNow() - observedFrom,
				}),
			});

			await advanceInSteps(clock, { steps: 5, stepMs: PERIOD_MS });

			expect(store.deletedPositions).toEqual([broadcast.gone]);
		});

		it("keeps a position idle for less than the time since the first observation", async () => {
			broadcast.sweepWhile({
				activity: () => ({ kind: "idle", idleMs: PERIOD_MS - 1 }),
			});

			await advanceInSteps(clock, { steps: 10, stepMs: PERIOD_MS });

			expect(store.deletedPositions).toEqual([]);
		});

		it("keeps a position its first observation shows idle for longer than its threshold", async () => {
			broadcast.sweepWhile({
				activity: () => ({ kind: "idle", idleMs: MINUTE_MS }),
			});

			await advanceInSteps(clock, { steps: 4, stepMs: PERIOD_MS });

			expect(store.deletedPositions).toEqual([]);
		});

		it("keeps a position whose mark changes between observations", async () => {
			let reads = 0;
			broadcast.sweepWhile({
				activity: () => {
					reads += 1;
					return { kind: "marked", mark: String(reads) };
				},
			});

			await advanceInSteps(clock, { steps: 10, stepMs: PERIOD_MS });

			expect(store.deletedPositions).toEqual([]);
		});

		it("keeps a position across a reconnect of the connection that observes it, judging it again from the first observation after", async () => {
			broadcast.sweepWhile({
				connection: inTurn("first", "first", "second"),
			});

			await advanceInSteps(clock, { steps: 6, stepMs: PERIOD_MS });
			const beforeTheThreshold = Array.from(store.deletedPositions);
			await advanceInSteps(clock, { steps: 1, stepMs: PERIOD_MS });

			expect([beforeTheThreshold, store.deletedPositions]).toEqual([
				[],
				[broadcast.gone],
			]);
		});

		it("keeps its own instance's position", async () => {
			broadcast.sweepWhile({
				positions: [{ ...broadcast.gone, instanceId: SweepingInstance.ID }],
			});

			await advanceInSteps(clock, { steps: 10, stepMs: PERIOD_MS });

			expect(store.deletedPositions).toEqual([]);
		});

		it("keeps a position of a subscription whose entry is not a broadcast one", async () => {
			broadcast.sweepWhile({
				declaredAs: ordersSubscription("refresh-cache", {
					delivery: DeliveryMode.Competing,
					leaseMs: BROADCAST_LEASE_MS,
				}),
			});

			await advanceInSteps(clock, { steps: 10, stepMs: PERIOD_MS });

			expect(store.deletedPositions).toEqual([]);
		});

		describe("when stopped", () => {
			it("waits for an observation in progress to end", async () => {
				const release = store.hold("observePositions");
				const started = broadcast.sweepWhile();
				await advanceInSteps(clock, { steps: 1, stepMs: PERIOD_MS });

				expect(await drainsWhileHeld(started, release)).toBe(false);
			});

			it("waits for a delete in progress to end", async () => {
				const release = store.hold("deleteInstancePosition");
				const started = broadcast.sweepWhile();
				await advanceInSteps(clock, { steps: 5, stepMs: PERIOD_MS });

				expect(await drainsWhileHeld(started, release)).toBe(false);
			});
		});

		describe("when deleting a dead position fails", () => {
			const refused = new Error("refused");

			beforeEach(async () => {
				store.failNextPositionDeleteWith(refused);
				broadcast.sweepWhile();

				await advanceInSteps(clock, { steps: 6, stepMs: PERIOD_MS });
			});

			it("reports the failure", () => {
				expect(sweeping.failures).toEqual([{ topic: orders, cause: refused }]);
			});

			it("deletes the position at the next observation", () => {
				expect(store.deletedPositions).toEqual([broadcast.gone]);
			});

			it("sweeps the topic each period", () => {
				expect(store.sweeps).toHaveLength(6);
			});
		});

		describe("when deleting the first of two dead positions fails", () => {
			it("deletes the other at that observation", async () => {
				const otherInstance = {
					...broadcast.gone,
					instanceId: "00000000000000cc",
				};
				store.failNextPositionDeleteWith(new Error("refused"));
				broadcast.sweepWhile({
					positions: [broadcast.gone, otherInstance],
				});

				await advanceInSteps(clock, { steps: 5, stepMs: PERIOD_MS });

				expect(store.deletedPositions).toEqual([otherInstance]);
			});
		});

		describe("when observing fails", () => {
			const refused = new Error("refused");

			beforeEach(async () => {
				store.failObservationsWith(refused);
				broadcast.sweepWhile();

				await advanceInSteps(clock, { steps: 1, stepMs: PERIOD_MS });
			});

			it("reports the failure", () => {
				expect(sweeping.failures).toEqual([{ topic: orders, cause: refused }]);
			});

			it("still sweeps the topic", () => {
				expect(store.sweeps).toHaveLength(1);
			});
		});
	});
});
