import { beforeEach, describe, expect, it } from "bun:test";
import { DeliveryMode } from "../domain/delivery-mode";
import { Retention } from "../domain/retention";
import { RetryPolicy } from "../domain/retry-policy";
import { Subscription } from "../domain/subscription";
import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopologyEntry } from "../domain/topology-entry";
import { Bytes } from "../ports/codec";
import {
	GapTotals,
	ParkedExpiry,
	PositionActivity,
	SubscriptionBacklog,
	SweptGap,
} from "../ports/retention-sweep";
import { SweepRefusedError } from "../ports/sweep-refused-error";
import { nextTurn, settlesWithinATurn } from "../test-support/event-loop-turn";
import { RecordingRetentionSweep } from "../test-support/recording-retention-sweep";
import { rejectionOf } from "../test-support/rejection-of";
import { windowSettings } from "../test-support/window-settings";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import {
	FakeTopologyStore,
	TopologyGuards,
	UNGUARDED,
} from "../testing/fake-topology-store";
import { RecordingHandler } from "../testing/recording-handler";
import { RetentionSweeper } from "./retention-sweeper";
import { ServerClock } from "./server-clock";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const NONE_EXPIRED = { expired: 0, unknown: 0 };
const NONE_LOST: GapTotals = {
	neverDelivered: { count: 0, bound: "exact" },
	removedWhilePending: { count: 0, bound: "exact" },
	unknown: 0,
};
const SERVER_AHEAD_MS = 5_000;
const SWEEPING_INSTANCE = "00000000000000aa";
const GONE_INSTANCE = "00000000000000bb";
/** A broadcast lease whose threshold, three leases, is 15 s: a period of 4.8 s puts the fourth observation after the first 14.4 s later, and the fifth 19.2 s later. */
const BROADCAST_LEASE_MS = 5_000;
const PERIOD_MS = 4_800;
/** A broadcast lease whose threshold, three leases, is four periods: 19.2 s. */
const FOUR_PERIOD_THRESHOLD_LEASE_MS = 6_400;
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
	let failures: { topic: Topic; cause: unknown }[];
	let counted: SweptGap[];
	let expired: ParkedExpiry[];
	let guards: TopologyGuards;

	beforeEach(() => {
		clock = new FakeClock(new Date(1_000_000_000));
		store = new RecordingRetentionSweep();
		server = new FakeServer();
		failures = [];
		counted = [];
		expired = [];
		guards = UNGUARDED;
	});

	function sweeper(fraction = 0.5): RetentionSweeper {
		const serverClock = new ServerClock(
			{ serverTime: async () => clock.now().getTime() + SERVER_AHEAD_MS },
			clock,
		);
		const sweeper = new RetentionSweeper({
			instanceId: SWEEPING_INSTANCE,
			store,
			clock,
			random: new FakeRandom(fraction),
			serverClock,
			topology: new FakeTopologyStore(server, clock, guards),
			failed: (topic, cause) => failures.push({ topic, cause }),
			counted: (gap) => counted.push(gap),
			expired: (expiry) => expired.push(expiry),
		});

		sweeper.track(orders);

		return sweeper;
	}

	async function elapse(ms: number): Promise<void> {
		clock.advance(ms);
		await nextTurn();
	}

	function declared(
		name: string,
		options: { delivery?: DeliveryMode; parkingAgeMs?: number } = {},
	): Subscription {
		return new Subscription({
			topic: orders,
			namespace: "billing",
			name,
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery: options.delivery ?? DeliveryMode.Competing,
			parkingAgeMs: options.parkingAgeMs,
		});
	}

	function recorded(subscription: SubscriptionAddress, entry: Bytes): void {
		server.createEntry({ kind: "subscription", subscription }, entry);
	}

	function address(subscription: Subscription): SubscriptionAddress {
		return new SubscriptionAddress(subscription);
	}

	it("sweeps a topic it uses once its period passes, at its age before server time", async () => {
		const started = sweeper();
		started.govern(windowSettings(10 * MINUTE_MS));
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
				parkings: [],
				expired: expect.any(Function),
			},
		]);
	});

	it("sweeps the parking of each subscription the topic's index lists, at its recorded parking age before server time", async () => {
		const charge = declared("charge", { parkingAgeMs: HOUR_MS });
		const refund = declared("refund", { parkingAgeMs: 2 * HOUR_MS });
		for (const subscription of [charge, refund])
			recorded(
				address(subscription),
				TopologyEntry.forSubscription(subscription, 0).encode(),
			);
		const started = sweeper(0);
		started.govern(windowSettings(MINUTE_MS));
		started.start();

		await elapse(4_800);

		const serverNowMs = clock.now().getTime() + SERVER_AHEAD_MS;

		expect(store.sweeps.map(({ parkings }) => parkings)).toEqual([
			[
				{ subscription: address(charge), cutoffMs: serverNowMs - HOUR_MS },
				{
					subscription: address(refund),
					cutoffMs: serverNowMs - 2 * HOUR_MS,
				},
			],
		]);
	});

	it.each([
		[
			"a broadcast subscription, which parks nothing",
			(subscription: Subscription) =>
				TopologyEntry.forSubscription(
					declared(subscription.name, { delivery: DeliveryMode.Broadcast }),
					0,
				).encode(),
		],
		[
			"a retired subscription, whose parking the retire deleted",
			(subscription: Subscription) =>
				TopologyEntry.forSubscription(subscription, 0).retire().encode(),
		],
		[
			"a subscription whose entry it cannot read",
			() => new TextEncoder().encode("{}"),
		],
	])("sweeps no parking of %s", async (_, entry) => {
		const charge = declared("charge");
		recorded(address(charge), entry(charge));
		const started = sweeper(0);
		started.govern(windowSettings(MINUTE_MS));
		started.start();

		await elapse(4_800);

		expect(store.sweeps.map(({ parkings }) => parkings)).toEqual([[]]);
	});

	it("sweeps no parking of a subscription the index lists with no entry", async () => {
		server.seedIndexMember(charge);
		const started = sweeper(0);
		started.govern(windowSettings(MINUTE_MS));
		started.start();

		await elapse(4_800);

		expect(store.sweeps.map(({ parkings }) => parkings)).toEqual([[]]);
	});

	it("reports each count of expired parked messages a sweep adds", async () => {
		const expiries: ParkedExpiry[] = [
			{ subscription: charge, count: 4, bound: "exact" },
			{ subscription: charge, count: 1, bound: "unknown" },
		];
		store.expireOnSweep(expiries);
		const started = sweeper(0);
		started.govern(windowSettings(MINUTE_MS));
		started.start();

		await elapse(4_800);

		expect(expired).toEqual(expiries);
	});

	it.each([
		{
			share: "a tenth of a short age",
			draw: "at its shortest",
			maxAgeMs: MINUTE_MS,
			fraction: 0,
			periodMs: 4_800,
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
			const started = sweeper(fraction);
			started.govern(windowSettings(maxAgeMs));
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
		started.govern(windowSettings(MINUTE_MS));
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
		const started = sweeper(0);
		started.govern(windowSettings(MINUTE_MS));
		started.start();
		await nextTurn();
		store.holdGaps([{ subscription: charge, totals, parked: NONE_EXPIRED }]);

		await elapse(4_800);

		expect(started.gaps()).toEqual([
			{ subscription: charge, totals, parked: NONE_EXPIRED },
		]);
	});

	it("reports the backlog the broker holds once a sweep ends", async () => {
		const backlog: SubscriptionBacklog[] = [
			{ subscription: charge, lag: 4, parked: 2 },
		];
		const started = sweeper(0);
		started.govern(windowSettings(MINUTE_MS));
		started.start();
		await nextTurn();
		store.holdBacklog(backlog);

		await elapse(4_800);

		expect(started.backlog()).toEqual(backlog);
	});

	it("reports what the broker already holds for the topics it knows once it starts", async () => {
		const gaps = [
			{ subscription: charge, totals: NONE_LOST, parked: NONE_EXPIRED },
		];
		const backlog = [{ subscription: charge, lag: 3, parked: 1 }];
		store.holdGaps(gaps);
		store.holdBacklog(backlog);
		const topics = sweeper();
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
		store.holdBacklog(backlog);
		const topics = sweeper();
		topics.start();
		topics.govern(windowSettings(HOUR_MS, [refunds]));

		topics.track(refunds);
		await nextTurn();

		expect(topics.backlog()).toEqual(backlog);
	});

	it("reads what the broker holds for a topic once however often it reads its retention", async () => {
		const topics = sweeper();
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
		const started = sweeper(0);
		started.govern(windowSettings(MINUTE_MS));
		started.start();

		await elapse(4_800);

		expect(counted).toEqual(swept);
	});

	it("ends a sweep's signal once its period passes", async () => {
		const release = Promise.withResolvers<void>();
		store.holdUntil(release.promise);
		const started = sweeper(0);
		started.govern(windowSettings(MINUTE_MS));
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
		started.govern(windowSettings(MINUTE_MS));
		started.start();

		started.govern(windowSettings(MINUTE_MS));
		await elapse(4_800);

		expect(store.sweeps).toHaveLength(1);
	});

	it("sweeps a topic it starts using after reading its retention", async () => {
		const started = sweeper(0);
		started.start();
		started.govern(windowSettings(MINUTE_MS, [orders, refunds]));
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

	describe("when a subscription the topic's index lists is retired", () => {
		function retiredWithPosition(name: string): Subscription {
			const subscription = declared(name);

			server.createTopic(orders);
			server.createPosition(subscription, "new");
			recorded(
				address(subscription),
				TopologyEntry.forSubscription(subscription, 0).retire().encode(),
			);

			return subscription;
		}

		it("deletes the subscription's position within one period", async () => {
			const charge = retiredWithPosition("charge");
			const started = sweeper(0);
			started.govern(windowSettings(MINUTE_MS));
			started.start();

			await elapse(4_800);

			expect(server.inspectPosition(charge)).toEqual({
				kind: "absent",
				lost: ["messages"],
			});
		});

		it("still sweeps the topic", async () => {
			retiredWithPosition("charge");
			const started = sweeper(0);
			started.govern(windowSettings(MINUTE_MS));
			started.start();

			await elapse(4_800);

			expect(store.sweeps.length).toBe(1);
		});

		describe("when deleting the position fails", () => {
			it("reports the failure and still sweeps the topic", async () => {
				const refused = new Error("refused");
				retiredWithPosition("charge");
				server.failPositionDeletesWith(refused);
				const started = sweeper(0);
				started.govern(windowSettings(MINUTE_MS));
				started.start();

				await elapse(4_800);

				expect({ failures, sweeps: store.sweeps.length }).toEqual({
					failures: [{ topic: orders, cause: refused }],
					sweeps: 1,
				});
			});
		});
	});

	describe("observing the broadcast positions of a topic", () => {
		const refreshCache = new Subscription({
			topic: orders,
			namespace: "billing",
			name: "refresh-cache",
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery: DeliveryMode.Broadcast,
			leaseMs: BROADCAST_LEASE_MS,
		});
		const gonePosition = {
			subscription: new SubscriptionAddress(refreshCache),
			instanceId: GONE_INSTANCE,
		};

		function observing({
			activity,
			connection = () => "first",
			instanceId = GONE_INSTANCE,
			declaredAs = refreshCache,
			alsoTracking = [],
		}: {
			readonly activity: () => PositionActivity;
			readonly connection?: () => string;
			readonly instanceId?: string;
			readonly declaredAs?: Subscription;
			readonly alsoTracking?: readonly Topic[];
		}): void {
			recorded(
				address(refreshCache),
				TopologyEntry.forSubscription(declaredAs, 0).encode(),
			);
			store.showPositions(() => ({
				connection: connection(),
				positions: [
					{
						subscription: gonePosition.subscription,
						instanceId,
						activity: activity(),
					},
				],
			}));
			const started = sweeper(0);

			for (const topic of alsoTracking) started.track(topic);
			started.govern(windowSettings(MINUTE_MS, [orders, ...alsoTracking]));
			started.start();
		}

		async function periods(count: number): Promise<void> {
			for (let period = 0; period < count; period++) await elapse(PERIOD_MS);
		}

		it("deletes a position whose mark stays the same across two observations its threshold apart", async () => {
			observing({
				activity: () => ({ kind: "marked", mark: "1700000000000" }),
			});

			await periods(5);

			expect(store.deletedPositions).toEqual([gonePosition]);
		});

		it("judges a position shown again after its delete from the first observation after it", async () => {
			observing({
				activity: () => ({ kind: "marked", mark: "1700000000000" }),
			});

			await periods(6);

			expect(store.deletedPositions).toEqual([gonePosition]);
		});

		it("deletes a position at the observation exactly its threshold after the first", async () => {
			observing({
				activity: () => ({ kind: "marked", mark: "1700000000000" }),
				declaredAs: new Subscription({
					topic: orders,
					namespace: "billing",
					name: "refresh-cache",
					handler: new RecordingHandler(),
					retry: new RetryPolicy({ maxAttempts: 1 }),
					delivery: DeliveryMode.Broadcast,
					leaseMs: FOUR_PERIOD_THRESHOLD_LEASE_MS,
				}),
			});

			await periods(5);

			expect(store.deletedPositions).toEqual([gonePosition]);
		});

		it("judges the positions of each topic it observes apart", async () => {
			observing({
				activity: () => ({ kind: "marked", mark: "1700000000000" }),
				alsoTracking: [refunds],
			});

			await periods(5);

			expect(store.deletedPositions).toEqual([gonePosition]);
		});

		it("deletes nothing before its threshold passes between two observations", async () => {
			observing({
				activity: () => ({ kind: "marked", mark: "1700000000000" }),
			});

			await periods(4);

			expect(store.deletedPositions).toEqual([]);
		});

		it("deletes a position idle at the second observation exactly as long as since the first", async () => {
			const observedFrom = clock.monotonicNow() + PERIOD_MS;
			observing({
				activity: () => ({
					kind: "idle",
					idleMs: clock.monotonicNow() - observedFrom,
				}),
			});

			await periods(5);

			expect(store.deletedPositions).toEqual([gonePosition]);
		});

		it("keeps a position idle for less than the time since the first observation", async () => {
			observing({ activity: () => ({ kind: "idle", idleMs: PERIOD_MS - 1 }) });

			await periods(10);

			expect(store.deletedPositions).toEqual([]);
		});

		it("keeps a position whose mark changes between observations", async () => {
			let reads = 0;
			observing({
				activity: () => {
					reads += 1;
					return { kind: "marked", mark: String(reads) };
				},
			});

			await periods(10);

			expect(store.deletedPositions).toEqual([]);
		});

		it("keeps a position across a reconnect of the connection that observes it, judging it again from the first observation after", async () => {
			let observations = 0;
			observing({
				activity: () => ({ kind: "marked", mark: "1700000000000" }),
				connection: () => {
					observations += 1;
					return observations < 3 ? "first" : "second";
				},
			});

			await periods(6);
			const beforeTheThreshold = [...store.deletedPositions];
			await periods(1);

			expect([beforeTheThreshold, store.deletedPositions]).toEqual([
				[],
				[gonePosition],
			]);
		});

		it("keeps its own instance's position", async () => {
			observing({
				activity: () => ({ kind: "marked", mark: "1700000000000" }),
				instanceId: SWEEPING_INSTANCE,
			});

			await periods(10);

			expect(store.deletedPositions).toEqual([]);
		});

		it("keeps a position of a subscription whose entry is not a broadcast one", async () => {
			observing({
				activity: () => ({ kind: "marked", mark: "1700000000000" }),
				declaredAs: new Subscription({
					topic: orders,
					namespace: "billing",
					name: "refresh-cache",
					handler: new RecordingHandler(),
					retry: new RetryPolicy({ maxAttempts: 1 }),
					delivery: DeliveryMode.Competing,
					leaseMs: BROADCAST_LEASE_MS,
				}),
			});

			await periods(10);

			expect(store.deletedPositions).toEqual([]);
		});

		describe("when deleting a dead position fails", () => {
			it("reports the failure and deletes the position at the next observation", async () => {
				const refused = new Error("refused");
				store.failNextPositionDeleteWith(refused);
				observing({
					activity: () => ({ kind: "marked", mark: "1700000000000" }),
				});

				await periods(6);

				expect({
					failures,
					deleted: store.deletedPositions,
					sweeps: store.sweeps.length,
				}).toEqual({
					failures: [{ topic: orders, cause: refused }],
					deleted: [gonePosition],
					sweeps: 6,
				});
			});
		});

		describe("when observing fails", () => {
			it("reports the failure and still sweeps the topic", async () => {
				const refused = new Error("refused");
				store.failObservationsWith(refused);
				observing({
					activity: () => ({ kind: "marked", mark: "1700000000000" }),
				});

				await periods(1);

				expect({ failures, sweeps: store.sweeps.length }).toEqual({
					failures: [{ topic: orders, cause: refused }],
					sweeps: 1,
				});
			});
		});
	});

	describe("when the topic's entry is retired", () => {
		function retiredTopic(): void {
			server.createEntry(
				{ kind: "topic", topic: orders },
				TopologyEntry.forTopic(
					new TopicDeclaration({
						topic: orders,
						owner: "billing",
						retention: Retention.window({ maxAgeMs: MINUTE_MS }),
					}),
					0,
				)
					.retire()
					.encode(),
			);
		}

		it("deletes the topic and the position and parked messages of each subscription its index lists", async () => {
			const charge = declared("charge");
			server.createTopic(orders);
			server.createPosition(charge, "new");
			server.park(charge.parkingAddress(), Uint8Array.of(1), {
				delivery: "1",
				parkedAtMs: 0,
			});
			recorded(
				address(charge),
				TopologyEntry.forSubscription(charge, 0).encode(),
			);
			retiredTopic();
			const started = sweeper(0);
			started.govern(windowSettings(MINUTE_MS));
			started.start();

			await elapse(4_800);

			expect({
				topic: server.inspectTopic(orders),
				position: server.inspectPosition(charge),
				parked: server.parkedEntries(charge, { limit: 100 }),
				listed: server.listSubscriptions(orders),
			}).toEqual({
				topic: { kind: "absent" },
				position: { kind: "absent", lost: ["messages"] },
				parked: [],
				listed: [],
			});
		});

		it("sweeps nothing of it", async () => {
			retiredTopic();
			const started = sweeper(0);
			started.govern(windowSettings(MINUTE_MS));
			started.start();

			await elapse(4_800);

			expect(store.sweeps).toEqual([]);
		});

		describe("when deleting the topic fails", () => {
			it("reports the failure and deletes again next period", async () => {
				const refused = new Error("refused");
				retiredTopic();
				server.createTopic(orders);
				server.failTopicDeletesWith(refused);
				const started = sweeper(0);
				started.govern(windowSettings(MINUTE_MS));
				started.start();

				await elapse(4_800);
				await elapse(4_800);

				expect(failures).toEqual([
					{ topic: orders, cause: refused },
					{ topic: orders, cause: refused },
				]);
			});
		});
	});

	describe.each<[string, { version?: number; settings: object }]>([
		["holds a value outside its bounds", { settings: { maxAgeMs: 0 } }],
		["is of a version it does not support", { version: 2, settings: {} }],
	])("when the topic's entry %s", (_, change) => {
		function unreadableTopicEntry(): void {
			const entry = TopologyEntry.forTopic(
				new TopicDeclaration({
					topic: orders,
					owner: "billing",
					retention: Retention.window({ maxAgeMs: MINUTE_MS }),
				}),
				0,
			).encode();
			const fields = JSON.parse(new TextDecoder().decode(entry));

			server.createEntry(
				{ kind: "topic", topic: orders },
				new TextEncoder().encode(
					JSON.stringify({
						...fields,
						...change,
						settings: { ...fields.settings, ...change.settings },
					}),
				),
			);
		}

		it("removes nothing of it, deletes no position its index lists, and sweeps every other topic", async () => {
			const charge = declared("charge");
			server.createTopic(orders);
			server.createPosition(charge, "new");
			recorded(
				address(charge),
				TopologyEntry.forSubscription(charge, 0).retire().encode(),
			);
			unreadableTopicEntry();
			const started = sweeper(0);
			started.track(refunds);
			started.govern(windowSettings(MINUTE_MS, [orders, refunds]));
			started.start();

			await elapse(4_800);

			expect({
				swept: store.sweeps.map((sweep) => sweep.topic.name),
				position: server.inspectPosition(charge).kind,
			}).toEqual({ swept: ["refunds"], position: "present" });
		});
	});

	describe("when the topic's entry cannot be read", () => {
		it("reports the failure and sweeps nothing of it", async () => {
			const refused = new Error("refused");
			guards = {
				...UNGUARDED,
				entryRead: async () => {
					throw refused;
				},
			};
			const started = sweeper(0);
			started.govern(windowSettings(MINUTE_MS));
			started.start();

			await elapse(4_800);

			expect({ failures, sweeps: store.sweeps }).toEqual({
				failures: [{ topic: orders, cause: refused }],
				sweeps: [],
			});
		});
	});

	describe("when not started", () => {
		it("sweeps nothing", async () => {
			sweeper(0).govern(windowSettings(MINUTE_MS));

			await elapse(MINUTE_MS);

			expect(store.sweeps).toEqual([]);
		});

		it("reads nothing", async () => {
			sweeper(0).govern(windowSettings(MINUTE_MS));

			await nextTurn();

			expect(store.totalReads).toBe(0);
		});
	});

	describe("when reading the gap totals fails", () => {
		it("reports the failure", async () => {
			const refused = new Error("refused");
			const started = sweeper(0);
			started.govern(windowSettings(MINUTE_MS));
			started.start();
			await nextTurn();
			store.failGapsWith(refused);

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
			store.failWith(new Error("refused"));
			const started = sweeper(0);
			started.govern(windowSettings(MINUTE_MS));
			started.start();
			await nextTurn();
			store.holdGaps([{ subscription: charge, totals, parked: NONE_EXPIRED }]);

			await elapse(4_800);

			expect(started.gaps()).toEqual([
				{ subscription: charge, totals, parked: NONE_EXPIRED },
			]);
		});

		it("reports the failure and sweeps again next period", async () => {
			const refused = new Error("refused");
			store.failWith(refused);
			const started = sweeper(0);
			started.govern(windowSettings(MINUTE_MS));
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

	describe("when the broker refuses a sweep for permission", () => {
		it("sweeps the topic again next period, so the broker runs the steps it may", async () => {
			const refused = new SweepRefusedError("permission");
			store.failWith(refused);
			const started = sweeper(0);
			started.govern(windowSettings(MINUTE_MS));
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

		it("still reports the gap totals the broker holds each period", async () => {
			const totals: GapTotals = {
				neverDelivered: { count: 1, bound: "exact" },
				removedWhilePending: { count: 0, bound: "exact" },
				unknown: 0,
			};
			store.failWith(new SweepRefusedError("permission"));
			const started = sweeper(0);
			started.govern(windowSettings(MINUTE_MS));
			started.start();
			await elapse(4_800);

			store.holdGaps([{ subscription: charge, totals, parked: NONE_EXPIRED }]);
			await elapse(4_800);

			expect(started.gaps()).toEqual([
				{ subscription: charge, totals, parked: NONE_EXPIRED },
			]);
		});

		it("keeps sweeping its other topics", async () => {
			store.failOn(orders, new SweepRefusedError("permission"));
			const started = sweeper(0);
			started.track(refunds);
			started.govern(windowSettings(MINUTE_MS, [orders, refunds]));
			started.start();

			await elapse(4_800);
			await elapse(4_800);

			expect(store.sweeps.map(({ topic }) => topic.name)).toEqual([
				"orders",
				"refunds",
				"orders",
				"refunds",
			]);
		});
	});

	describe("when the broker refuses a sweep for memory", () => {
		it("reports the refusal and sweeps again next period", async () => {
			const refused = new SweepRefusedError("memory");
			store.failWith(refused);
			const started = sweeper(0);
			started.govern(windowSettings(MINUTE_MS));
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

	describe("when a subscription lost a resource deleted outside flume", () => {
		it("records the loss", async () => {
			await sweeper().lost(charge, "messages");

			expect(store.losses).toEqual([
				{ subscription: charge, resource: "messages" },
			]);
		});

		it("reports lost messages as a gap of unknown size", async () => {
			await sweeper().lost(charge, "messages");

			expect({ counted, expired }).toEqual({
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
			await sweeper().lost(charge, "parking");

			expect({ counted, expired }).toEqual({
				counted: [],
				expired: [{ subscription: charge, count: 1, bound: "unknown" }],
			});
		});

		describe("when recording the loss fails", () => {
			const refused = new Error("refused");

			it("reports the failure and nothing lost", async () => {
				store.failLossesWith(refused);

				await sweeper().lost(charge, "messages");

				expect({ failures, counted }).toEqual({
					failures: [{ topic: orders, cause: refused }],
					counted: [],
				});
			});

			it("records the loss at the topic's next turn and reports it then", async () => {
				store.failLossesWith(refused);
				const started = sweeper(0);
				started.govern(windowSettings(MINUTE_MS));
				started.start();
				await started.lost(charge, "messages");
				store.failLossesWith(undefined);

				await elapse(4_800);

				expect({ losses: store.losses.length, counted }).toEqual({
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

			it("records it once however many turns it takes", async () => {
				store.failLossesWith(refused);
				const started = sweeper(0);
				started.govern(windowSettings(MINUTE_MS));
				started.start();
				await started.lost(charge, "messages");
				await elapse(4_800);
				store.failLossesWith(undefined);

				await elapse(4_800);
				await elapse(4_800);

				expect({
					losses: store.losses.length,
					counted: counted.length,
				}).toEqual({
					losses: 3,
					counted: 1,
				});
			});
		});
	});

	describe("when stopped", () => {
		it("ends the signal of a sweep in progress and reports no failure of it", async () => {
			const release = Promise.withResolvers<void>();
			store.holdUntil(release.promise);
			store.failWith(new Error("closed"));
			const started = sweeper(0);
			started.govern(windowSettings(MINUTE_MS));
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

		it("waits for a sweep in progress to end", async () => {
			const release = Promise.withResolvers<void>();
			store.holdUntil(release.promise);
			const started = sweeper(0);
			started.govern(windowSettings(MINUTE_MS));
			started.start();
			await elapse(4_800);

			started.stop();
			const drained = started.drained(new AbortController().signal);
			const drainedWhileSweeping = await settlesWithinATurn(drained);
			release.resolve();
			await drained;

			expect(drainedWhileSweeping).toBe(false);
		});

		it("waits for a loss record in progress to end", async () => {
			const release = Promise.withResolvers<void>();
			store.holdUntil(release.promise);
			const started = sweeper(0);
			const recording = started.lost(charge, "messages");

			started.stop();
			const drained = started.drained(new AbortController().signal);
			const drainedWhileRecording = await settlesWithinATurn(drained);
			release.resolve();
			await Promise.all([drained, recording]);

			expect(drainedWhileRecording).toBe(false);
		});

		it("rejects with its signal's reason once the signal aborts while a sweep is in progress", async () => {
			store.holdUntil(new Promise<void>(() => {}));
			const started = sweeper(0);
			started.govern(windowSettings(MINUTE_MS));
			started.start();
			await elapse(4_800);
			const deadline = new AbortController();
			const exceeded = new Error("stop deadline");

			started.stop();
			const drained = rejectionOf(started.drained(deadline.signal));
			deadline.abort(exceeded);

			expect(await drained).toBe(exceeded);
		});

		it("ends at once under an aborted signal when no sweep is in progress", async () => {
			const started = sweeper(0);

			started.stop();

			expect(
				await started.drained(AbortSignal.abort(new Error("stop deadline"))),
			).toBeUndefined();
		});

		it("leaves no timer behind", async () => {
			const started = sweeper(0);
			started.govern(windowSettings(MINUTE_MS));
			started.start();
			await elapse(4_800);

			started.stop();

			expect(clock.pendingTimers).toBe(0);
		});

		it("leaves no timer behind once a sweep in progress ends", async () => {
			const release = Promise.withResolvers<void>();
			store.holdUntil(release.promise);
			const started = sweeper(0);
			started.govern(windowSettings(MINUTE_MS));
			started.start();
			await elapse(4_800);

			started.stop();
			release.resolve();
			await started.drained(new AbortController().signal);

			expect(clock.pendingTimers).toBe(0);
		});

		it("sweeps no more", async () => {
			const started = sweeper(0);
			started.govern(windowSettings(MINUTE_MS));
			started.start();

			started.stop();
			await elapse(MINUTE_MS);

			expect(store.sweeps).toEqual([]);
		});
	});
});
