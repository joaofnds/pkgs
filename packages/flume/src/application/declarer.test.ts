import { beforeEach, describe, expect, it } from "bun:test";
import { DeliveryMode } from "../domain/delivery-mode";
import { Retention } from "../domain/retention";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopologyEntry } from "../domain/topology-entry";
import { agedSettings } from "../test-support/aged-settings";
import { agedTopic } from "../test-support/aged-topic";
import { jsonBytes } from "../test-support/json-bytes";
import { ordersSubscription } from "../test-support/orders-subscription";
import { RacedTopologyStore } from "../test-support/raced-topology-store";
import { utf8Bytes } from "../test-support/utf8-bytes";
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

const charge = ordersSubscription("charge", { maxAttempts: 3 });
const broadcast = ordersSubscription("charge", {
	delivery: DeliveryMode.Broadcast,
	maxAttempts: 3,
});

describe(Declarer, () => {
	describe("when another writer creates each resource between its inspection and its create", () => {
		let store: RacedTopologyStore;

		beforeEach(() => {
			store = new RacedTopologyStore(new FakeServer(), new FakeClock());
			store.loseTopicCreatesTo([
				{ field: "max_msgs", declared: -1, actual: 1_000 },
			]);
			store.losePositionCreatesTo([
				{ field: "ack_wait", declared: 30_000, actual: 5_000 },
			]);
		});

		it("reports each setting the other writer's resources hold differently as drift on a declare", async () => {
			const outcome = await new Declarer(store).declare({
				topics: [orders],
				subscriptions: [charge],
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
			await new Declarer(store).declare({
				topics: [orders],
				subscriptions: [],
			});
			await new Declarer(store).declare({
				topics: [],
				subscriptions: [broadcast],
			});
			await store.deletePosition(broadcast);

			const outcome = await new Declarer(store).verify({
				topics: [],
				subscriptions: [broadcast],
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
		const topicEntry = { kind: "topic", topic } as const;
		const subscriptionEntry = {
			kind: "subscription",
			subscription: charge,
		} as const;
		const unreadable = utf8Bytes("{");
		const newer = jsonBytes({ version: 2 });

		it.each([
			{
				entry: "subscription",
				state: "undecodable",
				address: subscriptionEntry,
				bytes: unreadable,
				reason: "invalid-record",
			},
			{
				entry: "subscription",
				state: "of a newer version",
				address: subscriptionEntry,
				bytes: newer,
				reason: "unsupported-record-version",
			},
			{
				entry: "topic",
				state: "undecodable",
				address: topicEntry,
				bytes: unreadable,
				reason: "invalid-record",
			},
			{
				entry: "topic",
				state: "of a newer version",
				address: topicEntry,
				bytes: newer,
				reason: "unsupported-record-version",
			},
		] as const)(
			"ends it with the entry's cause when its $entry entry is $state",
			async ({ address, bytes, reason }) => {
				const server = new FakeServer();
				server.createEntry(address, bytes);
				const store = new FakeTopologyStore(server, new FakeClock(), UNGUARDED);

				const ending = await new Declarer(store).endingOf(charge);

				expect(ending).toBe(reason);
			},
		);
	});

	describe("the topic retentions it reports", () => {
		const refunds = new Topic("refunds");
		const RECORDED_AGE_MS = 120_000;
		const LATER_AGE_MS = 60_000;
		const REFUNDS_AGE_MS = 90_000;

		let topology: FakeTopologyStore;

		beforeEach(() => {
			topology = new FakeTopologyStore(
				new FakeServer(),
				new FakeClock(),
				UNGUARDED,
			);
		});

		it("reports the retention recorded for a topic it declares, over its own", async () => {
			await new Declarer(topology).declare({
				topics: [agedTopic(topic, RECORDED_AGE_MS)],
				subscriptions: [],
			});

			const { retentions } = await new Declarer(topology).declare({
				topics: [agedTopic(topic, LATER_AGE_MS)],
				subscriptions: [],
			});

			expect(retentions).toEqual(
				new Map([[topic.key(), agedSettings(RECORDED_AGE_MS)]]),
			);
		});

		it("reports the retention recorded for the topic of a subscription it declares on another instance's topic", async () => {
			await new Declarer(topology).declare({
				topics: [agedTopic(topic, RECORDED_AGE_MS)],
				subscriptions: [],
			});

			const { retentions } = await new Declarer(topology).declare({
				topics: [],
				subscriptions: [charge],
			});

			expect(retentions).toEqual(
				new Map([[topic.key(), agedSettings(RECORDED_AGE_MS)]]),
			);
		});

		it("reports the retention recorded for the topic of a subscription it verifies", async () => {
			await new Declarer(topology).declare({
				topics: [agedTopic(topic, RECORDED_AGE_MS)],
				subscriptions: [charge],
			});

			const { retentions } = await new Declarer(topology).verify({
				topics: [],
				subscriptions: [charge],
			});

			expect(retentions).toEqual(
				new Map([[topic.key(), agedSettings(RECORDED_AGE_MS)]]),
			);
		});

		it("rereads the retentions recorded for its topics and for its subscriptions' topics", async () => {
			await new Declarer(topology).declare({
				topics: [
					agedTopic(topic, RECORDED_AGE_MS),
					agedTopic(refunds, REFUNDS_AGE_MS),
				],
				subscriptions: [charge],
			});

			const { retentions } = await new Declarer(topology).observe(
				{
					topics: [agedTopic(refunds, REFUNDS_AGE_MS)],
					subscriptions: [charge],
				},
				[],
			);

			expect(retentions).toEqual(
				new Map([
					[refunds.key(), agedSettings(REFUNDS_AGE_MS)],
					[topic.key(), agedSettings(RECORDED_AGE_MS)],
				]),
			);
		});

		it("reports a subscription's topic whose entry it cannot reread as unread", async () => {
			const server = new FakeServer();
			server.createEntry({ kind: "topic", topic }, utf8Bytes("{"));
			const topology = new FakeTopologyStore(
				server,
				new FakeClock(),
				UNGUARDED,
			);

			const { unread } = await new Declarer(topology).observe(
				{
					topics: [],
					subscriptions: [charge],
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
			server.createEntry({ kind: "topic", topic }, utf8Bytes("{"));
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
