import { beforeEach, describe, expect, it } from "bun:test";
import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { TopicSettings } from "../domain/topology-entry";
import { GapTotals, SweptGap } from "../ports/retention-sweep";
import { nextTurn } from "../test-support/event-loop-turn";
import { RecordingRetentionSweep } from "../test-support/recording-retention-sweep";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { RetentionSweeper } from "./retention-sweeper";
import { ServerClock } from "./server-clock";

const MINUTE_MS = 60_000;
const SERVER_AHEAD_MS = 5_000;
const orders = new Topic("orders");
const refunds = new Topic("refunds");
const charge = new SubscriptionAddress({
	topic: orders,
	namespace: "billing",
	name: "charge",
});

function window(
	maxAgeMs: number,
	topics: readonly Topic[] = [orders],
): ReadonlyMap<string, TopicSettings> {
	return new Map(
		topics.map((topic) => [topic.key(), { strategy: "window", maxAgeMs }]),
	);
}

describe(RetentionSweeper, () => {
	let clock: FakeClock;
	let store: RecordingRetentionSweep;
	let failures: { topic: Topic; cause: unknown }[];
	let counted: SweptGap[];

	beforeEach(() => {
		clock = new FakeClock(new Date(1_000_000_000));
		store = new RecordingRetentionSweep();
		failures = [];
		counted = [];
	});

	function sweeper(fraction = 0.5): RetentionSweeper {
		const serverClock = new ServerClock(
			{ serverTime: async () => clock.now().getTime() + SERVER_AHEAD_MS },
			clock,
		);
		const sweeper = new RetentionSweeper({
			store,
			clock,
			random: new FakeRandom(fraction),
			serverClock,
			failed: (topic, cause) => failures.push({ topic, cause }),
			counted: (gap) => counted.push(gap),
		});
		sweeper.track(orders);
		return sweeper;
	}

	async function elapse(ms: number): Promise<void> {
		clock.advance(ms);
		await nextTurn();
	}

	it("sweeps a topic it uses once its period passes, at its age before server time", async () => {
		const started = sweeper();
		started.govern(window(10 * MINUTE_MS));
		started.start();

		await elapse(54_000);

		expect(store.sweeps).toEqual([
			{
				topic: orders,
				strategy: "window",
				cutoffMs: clock.now().getTime() + SERVER_AHEAD_MS - 10 * MINUTE_MS,
				periodMs: MINUTE_MS,
				signal: expect.any(AbortSignal),
				counted: expect.any(Function),
			},
		]);
	});

	it.each([
		["a tenth of a short age", MINUTE_MS, 0, 4_800],
		["a tenth of a short age", MINUTE_MS, 0.999, 5_999],
		["a minute for a long age", 60 * MINUTE_MS, 0, 48_000],
		["a minute for a long age", 60 * MINUTE_MS, 0.999, 59_988],
	])(
		"draws each period from 80%% to 100%% of %s",
		async (_, maxAgeMs, fraction, periodMs) => {
			const started = sweeper(fraction);
			started.govern(window(maxAgeMs));
			started.start();

			await elapse(periodMs - 1);
			const before = store.sweeps.length;
			await elapse(1);

			expect({ before, after: store.sweeps.length }).toEqual({
				before: 0,
				after: 1,
			});
		},
	);

	it("sweeps again each period", async () => {
		const started = sweeper(0);
		started.govern(window(MINUTE_MS));
		started.start();

		await elapse(4_800);
		await elapse(4_800);

		expect(store.sweeps).toHaveLength(2);
	});

	it("reports the gap totals the broker holds once a sweep ends", async () => {
		const totals: GapTotals = {
			neverDelivered: { count: 3, bound: "atMost" },
			removedWhilePending: { count: 1, bound: "exact" },
			unknown: 0,
		};
		store.holdGaps([{ subscription: charge, totals }]);
		const started = sweeper(0);
		started.govern(window(MINUTE_MS));
		started.start();

		await elapse(4_800);

		expect(started.gaps()).toEqual([{ subscription: charge, totals }]);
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
		const started = sweeper(0);
		started.govern(window(MINUTE_MS));
		started.start();

		await elapse(4_800);

		expect(counted).toEqual(swept);
	});

	it("ends a sweep's signal once its period passes", async () => {
		const release = Promise.withResolvers<void>();
		store.holdUntil(release.promise);
		const started = sweeper(0);
		started.govern(window(MINUTE_MS));
		started.start();
		await elapse(4_800);
		const [running] = store.sweeps;

		await elapse(5_999);
		const beforePeriod = running?.signal.aborted;
		await elapse(1);

		expect({ beforePeriod, after: running?.signal.aborted }).toEqual({
			beforePeriod: false,
			after: true,
		});
	});

	it("sweeps a topic once a period however often it reads its retention", async () => {
		const started = sweeper(0);
		started.govern(window(MINUTE_MS));
		started.start();

		started.govern(window(MINUTE_MS));
		await elapse(4_800);

		expect(store.sweeps).toHaveLength(1);
	});

	it("sweeps a topic it starts using after reading its retention", async () => {
		const started = sweeper(0);
		started.start();
		started.govern(window(MINUTE_MS, [orders, refunds]));
		await elapse(4_800);

		started.track(refunds);
		await elapse(4_800);

		expect(store.sweeps.map(({ topic }) => topic.name)).toEqual([
			"orders",
			"orders",
			"refunds",
		]);
	});

	it("sweeps no topic whose retention it has not read", async () => {
		sweeper(0).start();

		await elapse(MINUTE_MS);

		expect(store.sweeps).toEqual([]);
	});

	describe("when not started", () => {
		it("sweeps nothing", async () => {
			sweeper(0).govern(window(MINUTE_MS));

			await elapse(MINUTE_MS);

			expect(store.sweeps).toEqual([]);
		});
	});

	describe("when reading the gap totals fails", () => {
		it("reports the failure", async () => {
			const refused = new Error("refused");
			store.failGapsWith(refused);
			const started = sweeper(0);
			started.govern(window(MINUTE_MS));
			started.start();

			await elapse(4_800);

			expect(failures).toEqual([{ topic: orders, cause: refused }]);
		});
	});

	describe("when a sweep fails", () => {
		it("still reports the gap totals the broker holds", async () => {
			const totals: GapTotals = {
				neverDelivered: { count: 1, bound: "exact" },
				removedWhilePending: { count: 0, bound: "exact" },
				unknown: 0,
			};
			store.holdGaps([{ subscription: charge, totals }]);
			store.failWith(new Error("refused"));
			const started = sweeper(0);
			started.govern(window(MINUTE_MS));
			started.start();

			await elapse(4_800);

			expect(started.gaps()).toEqual([{ subscription: charge, totals }]);
		});

		it("reports the failure and sweeps again next period", async () => {
			const refused = new Error("refused");
			store.failWith(refused);
			const started = sweeper(0);
			started.govern(window(MINUTE_MS));
			started.start();

			await elapse(4_800);
			await elapse(4_800);

			expect({ failures, sweeps: store.sweeps.length }).toEqual({
				failures: [
					{ topic: orders, cause: refused },
					{ topic: orders, cause: refused },
				],
				sweeps: 2,
			});
		});
	});

	describe("when stopped", () => {
		it("ends the signal of a sweep in progress and reports no failure of it", async () => {
			const release = Promise.withResolvers<void>();
			store.holdUntil(release.promise);
			store.failWith(new Error("closed"));
			const started = sweeper(0);
			started.govern(window(MINUTE_MS));
			started.start();
			await elapse(4_800);

			started.stop();
			release.resolve();
			await nextTurn();

			expect({
				aborted: store.sweeps[0]?.signal.aborted,
				failures,
			}).toEqual({ aborted: true, failures: [] });
		});

		it("leaves no timer behind", async () => {
			const started = sweeper(0);
			started.govern(window(MINUTE_MS));
			started.start();
			await elapse(4_800);

			started.stop();

			expect(clock.pendingTimers).toBe(0);
		});

		it("sweeps no more", async () => {
			const started = sweeper(0);
			started.govern(window(MINUTE_MS));
			started.start();

			started.stop();
			await elapse(MINUTE_MS);

			expect(store.sweeps).toEqual([]);
		});
	});
});
