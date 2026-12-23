import { describe, expect, it } from "bun:test";
import { defaultDeduplicationWindow } from "../domain/deduplication-window";
import { DeliveryMode } from "../domain/delivery-mode";
import { Retention } from "../domain/retention";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopicSettings, TopologyEntry } from "../domain/topology-entry";
import { ordersSubscription } from "../test-support/orders-subscription";
import { RacedTopologyStore } from "../test-support/raced-topology-store";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { FakeTopologyStore, UNGUARDED } from "../testing/fake-topology-store";
import { Declarer } from "./declarer";

const topic = new Topic("orders");

const orders = new TopicDeclaration({
	topic,
	owner: "billing",
	retention: Retention.DEFAULT,
});

describe(Declarer, () => {
	describe("when another writer creates each resource between its inspection and its create", () => {
		function racedStore(): RacedTopologyStore {
			const store = new RacedTopologyStore(new FakeServer(), new FakeClock());

			store.loseTopicCreatesTo([
				{ field: "max_msgs", declared: -1, actual: 1_000 },
			]);
			store.losePositionCreatesTo([
				{ field: "ack_wait", declared: 30_000, actual: 5_000 },
			]);

			return store;
		}

		it("reports each setting the other writer's resources hold differently as drift on a declare", async () => {
			const outcome = await new Declarer(racedStore()).declare({
				topics: [orders],
				subscriptions: [
					ordersSubscription("charge", {
						delivery: DeliveryMode.Competing,
						maxAttempts: 3,
					}),
				],
			});

			expect(outcome.drift).toEqual([
				{ topic: "orders", field: "max_msgs", declared: -1, actual: 1_000 },
				{
					topic: "orders",
					namespace: "billing",
					subscription: "charge",
					field: "ack_wait",
					declared: 30_000,
					actual: 5_000,
				},
			]);
		});

		it("reports the setting the other writer's position holds differently as drift on a verify", async () => {
			const store = racedStore();
			await new Declarer(store).declare({
				topics: [orders],
				subscriptions: [],
			});
			await new Declarer(store).declare({
				topics: [],
				subscriptions: [
					ordersSubscription("charge", {
						delivery: DeliveryMode.Broadcast,
						maxAttempts: 3,
					}),
				],
			});
			await store.deletePosition(
				ordersSubscription("charge", {
					delivery: DeliveryMode.Broadcast,
					maxAttempts: 3,
				}),
			);

			const outcome = await new Declarer(store).verify({
				topics: [],
				subscriptions: [
					ordersSubscription("charge", {
						delivery: DeliveryMode.Broadcast,
						maxAttempts: 3,
					}),
				],
			});

			expect(outcome.drift).toEqual([
				{
					topic: "orders",
					namespace: "billing",
					subscription: "charge",
					field: "ack_wait",
					declared: 30_000,
					actual: 5_000,
				},
			]);
		});
	});

	describe("when a subscription's position is gone", () => {
		const subscription = ordersSubscription("charge", {
			delivery: DeliveryMode.Competing,
			maxAttempts: 3,
		});
		const unreadable = new TextEncoder().encode("{");
		const newer = new TextEncoder().encode(JSON.stringify({ version: 2 }));

		function endingWith(
			address: "topic" | "subscription",
			bytes: Uint8Array,
		): Promise<string> {
			const server = new FakeServer();

			server.createEntry(
				address === "topic"
					? { kind: "topic", topic }
					: { kind: "subscription", subscription },
				bytes,
			);
			const store = new FakeTopologyStore(server, new FakeClock(), UNGUARDED);

			return new Declarer(store).endingOf(subscription);
		}

		it.each([
			["subscription", "undecodable", unreadable, "invalid-record"],
			[
				"subscription",
				"of a newer version",
				newer,
				"unsupported-record-version",
			],
			["topic", "undecodable", unreadable, "invalid-record"],
			["topic", "of a newer version", newer, "unsupported-record-version"],
		] as const)(
			"ends it with the entry's cause when its %s entry is %s",
			async (address, _, bytes, reason) => {
				expect(await endingWith(address, bytes)).toBe(reason);
			},
		);
	});

	describe("the topic retentions it reports", () => {
		const refunds = new Topic("refunds");
		const RECORDED_AGE_MS = 120_000;
		const LATER_AGE_MS = 60_000;
		const REFUNDS_AGE_MS = 90_000;

		function aged(declared: Topic, maxAgeMs: number): TopicDeclaration {
			return new TopicDeclaration({
				topic: declared,
				owner: "billing",
				retention: Retention.untilAcknowledged({ maxAgeMs }),
			});
		}

		function store(): FakeTopologyStore {
			return new FakeTopologyStore(
				new FakeServer(),
				new FakeClock(),
				UNGUARDED,
			);
		}

		function recorded(maxAgeMs: number): TopicSettings {
			return {
				strategy: "untilAcknowledged",
				maxAgeMs,
				deduplicationWindowMs: defaultDeduplicationWindow(maxAgeMs),
			};
		}

		it("reports the retention recorded for a topic it declares, over its own", async () => {
			const topology = store();
			await new Declarer(topology).declare({
				topics: [aged(topic, RECORDED_AGE_MS)],
				subscriptions: [],
			});

			const { retentions } = await new Declarer(topology).declare({
				topics: [aged(topic, LATER_AGE_MS)],
				subscriptions: [],
			});

			expect(retentions).toEqual(
				new Map([[topic.key(), recorded(RECORDED_AGE_MS)]]),
			);
		});

		it("reports the retention recorded for the topic of a subscription it declares on another instance's topic", async () => {
			const topology = store();
			await new Declarer(topology).declare({
				topics: [aged(topic, RECORDED_AGE_MS)],
				subscriptions: [],
			});

			const { retentions } = await new Declarer(topology).declare({
				topics: [],
				subscriptions: [
					ordersSubscription("charge", {
						delivery: DeliveryMode.Competing,
						maxAttempts: 3,
					}),
				],
			});

			expect(retentions).toEqual(
				new Map([[topic.key(), recorded(RECORDED_AGE_MS)]]),
			);
		});

		it("reports the retention recorded for the topic of a subscription it verifies", async () => {
			const topology = store();
			await new Declarer(topology).declare({
				topics: [aged(topic, RECORDED_AGE_MS)],
				subscriptions: [
					ordersSubscription("charge", {
						delivery: DeliveryMode.Competing,
						maxAttempts: 3,
					}),
				],
			});

			const { retentions } = await new Declarer(topology).verify({
				topics: [],
				subscriptions: [
					ordersSubscription("charge", {
						delivery: DeliveryMode.Competing,
						maxAttempts: 3,
					}),
				],
			});

			expect(retentions).toEqual(
				new Map([[topic.key(), recorded(RECORDED_AGE_MS)]]),
			);
		});

		it("rereads the retentions recorded for its topics and for its subscriptions' topics", async () => {
			const topology = store();
			await new Declarer(topology).declare({
				topics: [aged(topic, RECORDED_AGE_MS), aged(refunds, REFUNDS_AGE_MS)],
				subscriptions: [
					ordersSubscription("charge", {
						delivery: DeliveryMode.Competing,
						maxAttempts: 3,
					}),
				],
			});

			const { retentions } = await new Declarer(topology).observe(
				{
					topics: [aged(refunds, REFUNDS_AGE_MS)],
					subscriptions: [
						ordersSubscription("charge", {
							delivery: DeliveryMode.Competing,
							maxAttempts: 3,
						}),
					],
				},
				[],
			);

			expect(retentions).toEqual(
				new Map([
					[refunds.key(), recorded(REFUNDS_AGE_MS)],
					[topic.key(), recorded(RECORDED_AGE_MS)],
				]),
			);
		});

		it("reports a subscription's topic whose entry it cannot reread as unread", async () => {
			const server = new FakeServer();
			const subscription = ordersSubscription("charge", {
				delivery: DeliveryMode.Competing,
				maxAttempts: 3,
			});
			server.createEntry(
				{ kind: "topic", topic },
				new TextEncoder().encode("{"),
			);
			const topology = new FakeTopologyStore(
				server,
				new FakeClock(),
				UNGUARDED,
			);

			const { unread } = await new Declarer(topology).observe(
				{
					topics: [],
					subscriptions: [subscription],
				},
				[],
			);

			expect(unread.map(({ address }) => address)).toContainEqual({
				kind: "topic",
				topic,
			});
		});
	});

	describe("when one entry it observes is unreadable", () => {
		it("still reports the drift the other entries record", async () => {
			const refunds = new TopicDeclaration({
				topic: new Topic("refunds"),
				owner: "billing",
				retention: Retention.DEFAULT,
			});
			const server = new FakeServer();
			server.createEntry(
				{ kind: "topic", topic },
				new TextEncoder().encode("{"),
			);
			server.createEntry(
				{ kind: "topic", topic: refunds.topic },
				TopologyEntry.forTopic(
					new TopicDeclaration({
						topic: refunds.topic,
						owner: "billing",
						retention: Retention.window({ maxAgeMs: 60_000 }),
					}),
					0,
				).encode(),
			);
			const store = new FakeTopologyStore(server, new FakeClock(), UNGUARDED);

			const { drift } = await new Declarer(store).observe(
				{
					topics: [orders, refunds],
					subscriptions: [],
				},
				[],
			);

			expect(drift.map(({ topic, field }) => [topic, field])).toEqual([
				["refunds", "strategy"],
				["refunds", "maxAgeMs"],
				["refunds", "deduplicationWindowMs"],
			]);
		});
	});
});
