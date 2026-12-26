import { beforeEach, describe, expect, it } from "bun:test";

import { DeliveryMode } from "../domain/delivery-mode";
import { SubscriptionAddress } from "../domain/subscription-address";
import { SubscriptionEntry } from "../domain/subscription-entry";
import { Topic } from "../domain/topic";
import {
	GapTotals,
	ParkedExpiry,
	SubscriptionBacklog,
	SweptGap,
} from "../ports/retention-sweep";
import { SweepRefusedError } from "../ports/sweep-refused-error";
import { drainsWhileHeld } from "../test-support/drains-while-held";
import { elapse } from "../test-support/elapse";
import { nextTurn } from "../test-support/next-turn";
import { ordersSubscription } from "../test-support/orders-subscription";
import { recordSubscription } from "../test-support/record-subscription";
import { RecordingRetentionSweep } from "../test-support/recording-retention-sweep";
import { rejectionOf } from "../test-support/rejection-of";
import { SweepingInstance } from "../test-support/sweeping-instance";
import { utf8Bytes } from "../test-support/utf8-bytes";
import { windowSettings } from "../test-support/window-settings";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { RetentionSweeper } from "./retention-sweeper";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const SWEEP_DUE_MS = 4_800;
const NONE_EXPIRED = { expired: 0, unknown: 0 };
const NONE_LOST: GapTotals = {
	neverDelivered: { count: 0, bound: "exact" },
	removedWhilePending: { count: 0, bound: "exact" },
	unknown: 0,
};
const orders = new Topic("orders");
const refunds = new Topic("refunds");
const charge = new SubscriptionAddress({
	topic: orders,
	namespace: "billing",
	name: "charge",
});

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

	it("sweeps a topic it uses once its period passes, at its age before server time", async () => {
		const started = sweeping.sweeper();
		started.govern(windowSettings(10 * MINUTE_MS));
		started.start();

		await elapse(clock, 54_000);

		expect(store.sweeps).toEqual([
			{
				topic: orders,
				strategy: "window",
				cutoffServerMs:
					clock.now().getTime() +
					SweepingInstance.SERVER_AHEAD_MS -
					10 * MINUTE_MS,
				periodMs: MINUTE_MS,
				signal: expect.any(AbortSignal),
				counted: expect.any(Function),
				parkings: [],
				expired: expect.any(Function),
			},
		]);
	});

	it("sweeps the parking of each subscription the topic's index lists, at its recorded parking age before server time", async () => {
		const charged = ordersSubscription("charge", { parkingAgeMs: HOUR_MS });
		const refunded = ordersSubscription("refund", {
			parkingAgeMs: 2 * HOUR_MS,
		});
		recordSubscription(server, charged);
		recordSubscription(server, refunded);
		sweeping.sweepOrdersKeptFor(MINUTE_MS);

		await elapse(clock, SWEEP_DUE_MS);

		const serverNowMs =
			clock.now().getTime() + SweepingInstance.SERVER_AHEAD_MS;

		expect(store.sweeps.map(({ parkings }) => parkings)).toEqual([
			[
				{
					subscription: charged.address,
					cutoffServerMs: serverNowMs - HOUR_MS,
				},
				{
					subscription: refunded.address,
					cutoffServerMs: serverNowMs - 2 * HOUR_MS,
				},
			],
		]);
	});

	it.each([
		[
			"a broadcast subscription, which parks nothing",
			SubscriptionEntry.of(
				ordersSubscription("charge", { delivery: DeliveryMode.Broadcast }),
				0,
			).encode(),
		],
		[
			"a retired subscription, whose parking the retire deleted",
			SubscriptionEntry.of(ordersSubscription("charge"), 0).retire().encode(),
		],
		["a subscription whose entry it cannot read", utf8Bytes("{}")],
	])("sweeps no parking of %s", async (_, entry) => {
		server.state.createEntry(
			{ kind: "subscription", subscription: charge },
			entry,
		);
		sweeping.sweepOrdersKeptFor(MINUTE_MS);

		await elapse(clock, SWEEP_DUE_MS);

		expect(store.sweeps.map(({ parkings }) => parkings)).toEqual([[]]);
	});

	it("sweeps no parking of a subscription the index lists with no entry", async () => {
		server.state.seedIndexMember(charge);
		sweeping.sweepOrdersKeptFor(MINUTE_MS);

		await elapse(clock, SWEEP_DUE_MS);

		expect(store.sweeps.map(({ parkings }) => parkings)).toEqual([[]]);
	});

	it("reports each count of expired parked messages a sweep adds", async () => {
		const expiries: ParkedExpiry[] = [
			{ subscription: charge, count: 4, bound: "exact" },
			{ subscription: charge, count: 1, bound: "unknown" },
		];
		store.expireOnSweep(expiries);
		sweeping.sweepOrdersKeptFor(MINUTE_MS);

		await elapse(clock, SWEEP_DUE_MS);

		expect(sweeping.expired).toEqual(expiries);
	});

	it.each([
		{
			share: "a tenth of a short age",
			draw: "at its shortest",
			maxAgeMs: MINUTE_MS,
			fraction: 0,
			periodMs: SWEEP_DUE_MS,
		},
		{
			share: "a tenth of a short age",
			draw: "at its longest",
			maxAgeMs: MINUTE_MS,
			fraction: 0.999,
			periodMs: 5_999,
		},
		{
			share: "a minute for a long age",
			draw: "at its shortest",
			maxAgeMs: 60 * MINUTE_MS,
			fraction: 0,
			periodMs: 48_000,
		},
		{
			share: "a minute for a long age",
			draw: "at its longest",
			maxAgeMs: 60 * MINUTE_MS,
			fraction: 0.999,
			periodMs: 59_988,
		},
	])(
		"draws each period from 80%% to 100%% of $share, here $draw",
		async ({ maxAgeMs, fraction, periodMs }) => {
			const started = sweeping.sweeper(fraction);
			started.govern(windowSettings(maxAgeMs));
			started.start();

			await elapse(clock, periodMs - 1);
			const before = store.sweeps.length;
			await elapse(clock, 1);

			expect({ before, after: store.sweeps.length }).toEqual({
				before: 0,
				after: 1,
			});
		},
	);

	it("sweeps again each period", async () => {
		sweeping.sweepOrdersKeptFor(MINUTE_MS);

		await elapse(clock, SWEEP_DUE_MS);
		await elapse(clock, SWEEP_DUE_MS);

		expect(store.sweeps).toHaveLength(2);
	});

	it("reports the gap totals the broker holds once a sweep ends", async () => {
		const totals: GapTotals = {
			neverDelivered: { count: 3, bound: "atMost" },
			removedWhilePending: { count: 1, bound: "exact" },
			unknown: 0,
		};
		const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);
		await nextTurn();
		store.showGaps([{ subscription: charge, totals, parked: NONE_EXPIRED }]);

		await elapse(clock, SWEEP_DUE_MS);

		expect(started.gaps()).toEqual([
			{ subscription: charge, totals, parked: NONE_EXPIRED },
		]);
	});

	it("reports the backlog the broker holds once a sweep ends", async () => {
		const backlog: SubscriptionBacklog[] = [
			{ subscription: charge, lag: 4, parked: 2 },
		];
		const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);
		await nextTurn();
		store.showBacklog(backlog);

		await elapse(clock, SWEEP_DUE_MS);

		expect(started.backlog()).toEqual(backlog);
	});

	it("reports what the broker already holds for the topics it knows once it starts", async () => {
		const gaps = [
			{ subscription: charge, totals: NONE_LOST, parked: NONE_EXPIRED },
		];
		const backlog = [{ subscription: charge, lag: 3, parked: 1 }];
		store.showGaps(gaps);
		store.showBacklog(backlog);
		const topics = sweeping.sweeper();
		topics.govern(windowSettings(HOUR_MS));

		topics.start();
		await nextTurn();

		expect({ gaps: topics.gaps(), backlog: topics.backlog() }).toEqual({
			gaps,
			backlog,
		});
	});

	it("reports what the broker already holds for a topic it starts using while running", async () => {
		const backlog = [
			{
				subscription: new SubscriptionAddress({ ...charge, topic: refunds }),
				parked: 2,
			},
		];
		store.showBacklog(backlog);
		const topics = sweeping.sweeper();
		topics.start();

		topics.govern(windowSettings(HOUR_MS, [refunds]));
		await nextTurn();

		expect(topics.backlog()).toEqual(backlog);
	});

	it("reads what the broker holds for a topic once however often it reads its retention", async () => {
		const topics = sweeping.sweeper();
		topics.start();
		topics.govern(windowSettings(HOUR_MS));
		await nextTurn();

		topics.govern(windowSettings(HOUR_MS));
		await nextTurn();

		expect(store.totalReads).toBe(1);
	});

	it("reports each count a sweep adds to the gap totals", async () => {
		const swept: SweptGap[] = [
			{
				subscription: charge,
				cause: "never-delivered",
				count: 3,
				bound: "atMost",
			},
			{ subscription: charge, cause: "unknown", count: 1, bound: "unknown" },
		];
		store.countOnSweep(swept);
		sweeping.sweepOrdersKeptFor(MINUTE_MS);

		await elapse(clock, SWEEP_DUE_MS);

		expect(sweeping.counted).toEqual(swept);
	});

	it("ends a sweep's signal once its period passes", async () => {
		store.hold("sweep");
		sweeping.sweepOrdersKeptFor(MINUTE_MS);
		await elapse(clock, SWEEP_DUE_MS);
		const [running] = store.sweeps;

		await elapse(clock, 5_999);
		const beforePeriod = running?.signal.aborted;
		await elapse(clock, 1);

		expect({ beforePeriod, after: running?.signal.aborted }).toEqual({
			beforePeriod: false,
			after: true,
		});
	});

	it("sweeps a topic once a period however often it reads its retention", async () => {
		const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);

		started.govern(windowSettings(MINUTE_MS));
		await elapse(clock, SWEEP_DUE_MS);

		expect(store.sweeps).toHaveLength(1);
	});

	it("sweeps at the period of the retention it read last", async () => {
		const started = sweeping.sweepOrdersKeptFor(10 * MINUTE_MS);

		started.govern(windowSettings(MINUTE_MS));
		await elapse(clock, 48_000);
		await elapse(clock, SWEEP_DUE_MS);

		expect(store.sweeps.map(({ periodMs }) => periodMs)).toEqual([
			6_000, 6_000,
		]);
	});

	it("sweeps a topic it starts using while running", async () => {
		const started = sweeping.sweeper(0);
		started.start();
		started.govern(windowSettings(MINUTE_MS, [orders]));
		await elapse(clock, SWEEP_DUE_MS);

		started.govern(windowSettings(MINUTE_MS, [refunds]));
		await elapse(clock, SWEEP_DUE_MS);

		expect(store.sweeps.map(({ topic }) => topic.name)).toEqual([
			"orders",
			"orders",
			"refunds",
		]);
	});

	it("sweeps no topic whose retention it has not read", async () => {
		sweeping.sweeper(0).start();

		await elapse(clock, MINUTE_MS);

		expect(store.sweeps).toEqual([]);
	});

	describe("when not started", () => {
		it("sweeps nothing", async () => {
			sweeping.sweeper(0).govern(windowSettings(MINUTE_MS));

			await elapse(clock, MINUTE_MS);

			expect(store.sweeps).toEqual([]);
		});

		it("reads nothing", async () => {
			sweeping.sweeper(0).govern(windowSettings(MINUTE_MS));

			await nextTurn();

			expect(store.totalReads).toBe(0);
		});
	});

	describe("when reading the gap totals fails", () => {
		it("reports the failure", async () => {
			const refused = new Error("refused");
			sweeping.sweepOrdersKeptFor(MINUTE_MS);
			await nextTurn();
			store.failGapsWith(refused);

			await elapse(clock, SWEEP_DUE_MS);

			expect(sweeping.failures).toEqual([{ topic: orders, cause: refused }]);
		});

		it("still reports the backlog the broker holds", async () => {
			const backlog = { subscription: charge, lag: 4, parked: 2 };
			store.failGapsWith(new Error("refused"));
			store.showBacklog([backlog]);

			const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);
			await nextTurn();

			expect(started.backlog()).toEqual([backlog]);
		});
	});

	describe("when a subscription lost a resource deleted outside flume", () => {
		it("records the loss", async () => {
			await sweeping.sweeper().recordLoss(charge, "messages");

			expect(store.losses).toEqual([
				{ subscription: charge, resource: "messages" },
			]);
		});

		it("reports lost messages as a gap of unknown size", async () => {
			await sweeping.sweeper().recordLoss(charge, "messages");

			expect({ counted: sweeping.counted, expired: sweeping.expired }).toEqual({
				counted: [
					{
						subscription: charge,
						cause: "unknown",
						count: 1,
						bound: "unknown",
					},
				],
				expired: [],
			});
		});

		it("reports a lost parking as parked messages of unknown number that expired", async () => {
			await sweeping.sweeper().recordLoss(charge, "parking");

			expect({ counted: sweeping.counted, expired: sweeping.expired }).toEqual({
				counted: [],
				expired: [{ subscription: charge, count: 1, bound: "unknown" }],
			});
		});

		describe("when recording the loss fails", () => {
			const refused = new Error("refused");

			it("reports the failure and nothing lost", async () => {
				store.failLossesWith(refused);

				await sweeping.sweeper().recordLoss(charge, "messages");

				expect({
					failures: sweeping.failures,
					counted: sweeping.counted,
				}).toEqual({
					failures: [{ topic: orders, cause: refused }],
					counted: [],
				});
			});

			it("reads no counts again", async () => {
				store.failLossesWith(refused);

				await sweeping.sweeper().recordLoss(charge, "messages");

				expect(store.totalReads).toBe(0);
			});

			it("reports the failure again at each turn that cannot record it", async () => {
				store.failLossesWith(refused);
				const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);
				await started.recordLoss(charge, "messages");

				await elapse(clock, SWEEP_DUE_MS);
				await elapse(clock, SWEEP_DUE_MS);

				expect({
					failures: sweeping.failures,
					counted: sweeping.counted,
				}).toEqual({
					failures: Array(3).fill({ topic: orders, cause: refused }),
					counted: [],
				});
			});

			it("records the loss at the topic's next turn and reports it then", async () => {
				store.failLossesWith(refused);
				const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);
				await started.recordLoss(charge, "messages");
				store.restoreLosses();

				await elapse(clock, SWEEP_DUE_MS);

				expect({
					losses: store.losses.length,
					counted: sweeping.counted,
				}).toEqual({
					losses: 2,
					counted: [
						{
							subscription: charge,
							cause: "unknown",
							count: 1,
							bound: "unknown",
						},
					],
				});
			});

			it("records it no more once a turn succeeds", async () => {
				store.failLossesWith(refused);
				const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);
				await started.recordLoss(charge, "messages");
				await elapse(clock, SWEEP_DUE_MS);
				store.restoreLosses();

				await elapse(clock, SWEEP_DUE_MS);
				await elapse(clock, SWEEP_DUE_MS);

				expect(sweeping.counted).toHaveLength(1);
			});
		});
	});

	describe.each([
		["fails", new Error("connection lost")],
		[
			"is refused for permission",
			new SweepRefusedError({ reason: "permission" }),
		],
		["is refused for memory", new SweepRefusedError({ reason: "memory" })],
	])("when a sweep %s", (_, cause) => {
		it("reports the failure each period and sweeps again", async () => {
			store.failWith(cause);
			sweeping.sweepOrdersKeptFor(MINUTE_MS);

			await elapse(clock, SWEEP_DUE_MS);
			await elapse(clock, SWEEP_DUE_MS);

			expect({
				failures: sweeping.failures,
				sweeps: store.sweeps.length,
			}).toEqual({
				failures: [
					{ topic: orders, cause },
					{ topic: orders, cause },
				],
				sweeps: 2,
			});
		});

		it("still reports the gap totals the broker holds", async () => {
			const totals: GapTotals = {
				neverDelivered: { count: 1, bound: "exact" },
				removedWhilePending: { count: 0, bound: "exact" },
				unknown: 0,
			};
			store.failWith(cause);
			const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);
			await nextTurn();
			store.showGaps([{ subscription: charge, totals, parked: NONE_EXPIRED }]);

			await elapse(clock, SWEEP_DUE_MS);

			expect(started.gaps()).toEqual([
				{ subscription: charge, totals, parked: NONE_EXPIRED },
			]);
		});

		it("keeps sweeping its other topics", async () => {
			store.failOn(orders, cause);
			const started = sweeping.sweeper(0);
			started.govern(windowSettings(MINUTE_MS, [orders, refunds]));
			started.start();

			await elapse(clock, SWEEP_DUE_MS);
			await elapse(clock, SWEEP_DUE_MS);

			expect(store.sweeps.map(({ topic }) => topic.name)).toEqual([
				"orders",
				"refunds",
				"orders",
				"refunds",
			]);
		});
	});

	describe("when stopped", () => {
		it("ends the signal of a sweep in progress", async () => {
			const release = store.hold("sweep");
			store.failWith(new Error("closed"));
			const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);
			await elapse(clock, SWEEP_DUE_MS);

			started.stop();
			release();
			await nextTurn();

			expect(store.sweeps[0].signal.aborted).toBe(true);
		});

		it("reports no failure of the sweep it ends", async () => {
			const release = store.hold("sweep");
			store.failWith(new Error("closed"));
			const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);
			await elapse(clock, SWEEP_DUE_MS);

			started.stop();
			release();
			await nextTurn();

			expect(sweeping.failures).toEqual([]);
		});

		it("waits for a sweep in progress to end", async () => {
			const release = store.hold("sweep");
			const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);
			await elapse(clock, SWEEP_DUE_MS);

			expect(await drainsWhileHeld(started, release)).toBe(false);
		});

		it("waits for a loss record in progress to end", async () => {
			const release = store.hold("recordLoss");
			const started = sweeping.sweeper(0);
			void started.recordLoss(charge, "messages");

			expect(await drainsWhileHeld(started, release)).toBe(false);
		});

		it("waits for a loss it records again to end", async () => {
			store.failLossesWith(new Error("refused"));
			const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);
			await started.recordLoss(charge, "messages");
			store.restoreLosses();
			const release = store.hold("recordLoss");
			await elapse(clock, SWEEP_DUE_MS);

			expect(await drainsWhileHeld(started, release)).toBe(false);
		});

		it("reports a loss record in progress that fails", async () => {
			const refused = new Error("refused");
			const release = store.hold("recordLoss");
			store.failLossesWith(refused);
			const started = sweeping.sweeper(0);
			const recording = started.recordLoss(charge, "messages");

			started.stop();
			release();
			await recording;

			expect(sweeping.failures).toEqual([{ topic: orders, cause: refused }]);
		});

		it("rejects with its signal's reason once the signal aborts while a sweep is in progress", async () => {
			store.hold("sweep");
			const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);
			await elapse(clock, SWEEP_DUE_MS);
			const deadline = new AbortController();
			const exceeded = new Error("stop deadline");

			started.stop();
			const drained = rejectionOf(started.drained(deadline.signal));
			deadline.abort(exceeded);

			expect(await drained).toBe(exceeded);
		});

		it("leaves no timer behind", async () => {
			const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);
			await elapse(clock, SWEEP_DUE_MS);

			started.stop();

			expect(clock.pendingTimers).toBe(0);
		});

		it("leaves no timer behind once a sweep in progress ends", async () => {
			const release = store.hold("sweep");
			const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);
			await elapse(clock, SWEEP_DUE_MS);

			started.stop();
			release();
			await started.drained(new AbortController().signal);

			expect(clock.pendingTimers).toBe(0);
		});

		it("sweeps no more", async () => {
			const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);

			started.stop();
			await elapse(clock, MINUTE_MS);

			expect(store.sweeps).toEqual([]);
		});

		it("reads nothing for a topic whose retention it reads afterwards", async () => {
			const started = sweeping.sweeper(0);
			started.start();

			started.stop();
			started.govern(windowSettings(MINUTE_MS));
			await nextTurn();

			expect(store.totalReads).toBe(0);
		});

		describe.each(["gaps", "backlog"] as const)(
			"when a read of its %s is in progress",
			(call) => {
				it("waits for the read it started with", async () => {
					const release = store.hold(call);
					const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);

					expect(await drainsWhileHeld(started, release)).toBe(false);
				});

				it("waits for the read after a sweep", async () => {
					const started = sweeping.sweepOrdersKeptFor(MINUTE_MS);
					await nextTurn();
					const release = store.hold(call);
					await elapse(clock, SWEEP_DUE_MS);

					expect(await drainsWhileHeld(started, release)).toBe(false);
				});

				it("waits for the read after a recorded loss", async () => {
					const release = store.hold(call);
					const started = sweeping.sweeper(0);
					void started.recordLoss(charge, "messages");

					expect(await drainsWhileHeld(started, release)).toBe(false);
				});
			},
		);

		describe("when no sweep is in progress", () => {
			it("ends at once under an aborted signal", async () => {
				const started = sweeping.sweeper(0);

				started.stop();

				expect(
					await started.drained(AbortSignal.abort(new Error("stop deadline"))),
				).toBeUndefined();
			});
		});
	});
});
