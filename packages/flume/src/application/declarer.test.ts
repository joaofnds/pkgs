import { beforeEach, describe, expect, it } from "bun:test";

import { DeliveryMode } from "../domain/delivery-mode";
import { Retention } from "../domain/retention";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopicEntry } from "../domain/topic-entry";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";
import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import { agedSettings } from "../test-support/aged-settings";
import { agedTopic } from "../test-support/aged-topic";
import { fakeInstance } from "../test-support/fake-instance";
import { GatedTopologyStore } from "../test-support/gated-topology-store";
import { InterruptedTopologyStore } from "../test-support/interrupted-topology-store";
import { jsonBytes } from "../test-support/json-bytes";
import { limitedTopic } from "../test-support/limited-topic";
import { ordersSubscription } from "../test-support/orders-subscription";
import { RacedTopologyStore } from "../test-support/raced-topology-store";
import { recordTopic } from "../test-support/record-topic";
import { refusingWrites } from "../test-support/refusing-writes";
import { rejectionOf } from "../test-support/rejection-of";
import { retireTopic } from "../test-support/retire-topic";
import { StaleTopologyStore } from "../test-support/stale-topology-store";
import { VanishingTopologyStore } from "../test-support/vanishing-topology-store";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { FakeServerState } from "../testing/fake-server-state";
import { FakeTopologyStore } from "../testing/fake-topology-store";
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
	describe("declare", () => {
		const RECORDED_AGE_MS = 120_000;
		const LATER_AGE_MS = 60_000;

		let topology: FakeTopologyStore;

		beforeEach(() => {
			topology = new FakeTopologyStore(
				new FakeServerState(),
				fakeInstance(new FakeClock()),
			);
		});

		it("reports the retention recorded for a topic it declares, over its own", async () => {
			await new Declarer(topology).declare({
				topics: [agedTopic(topic, RECORDED_AGE_MS)],
				subscriptions: [],
			});

			const declared = await new Declarer(topology).declare({
				topics: [agedTopic(topic, LATER_AGE_MS)],
				subscriptions: [],
			});

			expect(declared.topicSettings).toEqual(
				new Map([[topic.name, agedSettings(RECORDED_AGE_MS)]]),
			);
		});

		it("reports the retention recorded for the topic of a subscription it declares on another instance's topic", async () => {
			await new Declarer(topology).declare({
				topics: [agedTopic(topic, RECORDED_AGE_MS)],
				subscriptions: [],
			});

			const declared = await new Declarer(topology).declare({
				topics: [],
				subscriptions: [charge],
			});

			expect(declared.topicSettings).toEqual(
				new Map([[topic.name, agedSettings(RECORDED_AGE_MS)]]),
			);
		});

		it("reports the retention recorded for the topic of a subscription it verifies", async () => {
			await new Declarer(topology).declare({
				topics: [agedTopic(topic, RECORDED_AGE_MS)],
				subscriptions: [charge],
			});

			const declared = await new Declarer(topology)
				.rulesToStart("verify")
				.apply({
					topics: [],
					subscriptions: [charge],
				});

			expect(declared.topicSettings).toEqual(
				new Map([[topic.name, agedSettings(RECORDED_AGE_MS)]]),
			);
		});
	});

	describe("when the broker still denies each resource after it has created it", () => {
		it("declares them", async () => {
			const store = new StaleTopologyStore(
				new FakeServerState(),
				fakeInstance(new FakeClock()),
			);

			const outcome = await new Declarer(store).declare({
				topics: [orders],
				subscriptions: [charge],
			});

			expect({
				topics: outcome.endedTopics,
				subscriptions: outcome.ended,
			}).toEqual({ topics: [], subscriptions: [] });
		});
	});

	describe("when another writer creates each resource between its inspection and its create", () => {
		let store: RacedTopologyStore;

		beforeEach(() => {
			store = new RacedTopologyStore(
				new FakeServerState(),
				fakeInstance(new FakeClock()),
			);
			store.loseTopicCreatesTo([
				{ field: "max_msgs", declared: -1, actual: 1_000 },
			]);
			store.losePositionCreatesTo([
				{ field: "ack_wait", declared: 30_000, actual: 5_000 },
			]);
		});

		it("gives the other writer's topic the declared settings on a declare", async () => {
			await new Declarer(store).declare({
				topics: [orders],
				subscriptions: [],
			});

			expect(await store.inspectTopic(orders)).toEqual({
				kind: "present",
				settings: [{ field: "max_msgs", declared: -1, actual: -1 }],
			});
		});

		it("reports each setting the other writer's position holds differently as drift on a declare", async () => {
			const outcome = await new Declarer(store).declare({
				topics: [orders],
				subscriptions: [charge],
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

			const outcome = await new Declarer(store).rulesToStart("verify").apply({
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

	describe("when another writer records the topic with other settings before it does", () => {
		it("gives the topic the settings in the record", async () => {
			const recorded = limitedTopic({ maxBytes: 2 });
			const server = new FakeServer();
			const store = new InterruptedTopologyStore(
				server.state,
				fakeInstance(new FakeClock()),
			);
			store.interruptTopicChange(() =>
				server.state.createEntry(
					{ kind: "topic", topic: recorded.topic },
					TopicEntry.of(recorded, 0).encode(),
				),
			);

			await new Declarer(store).declare({
				topics: [limitedTopic({})],
				subscriptions: [],
			});

			expect(server.state.isFull(recorded.topic, Uint8Array.of(1, 2, 3))).toBe(
				true,
			);
		});
	});

	describe("when the owner declares the topic and emits before a subscription's position exists", () => {
		it("starts the position at what the owner sent", async () => {
			const server = new FakeServer();
			const store = new InterruptedTopologyStore(
				server.state,
				fakeInstance(new FakeClock()),
			);
			store.interruptPositionCreate(() => {
				server.state.reconcileTopic(
					topic,
					Retention.window({ maxAgeMs: 60_000 }),
				);
				server.state.append(topic, jsonBytes("early"), 0);
			});

			await new Declarer(store).declare({
				topics: [],
				subscriptions: [charge],
			});

			expect(server.state.backlog(topic)).toEqual([
				expect.objectContaining({ lag: 1 }),
			]);
		});
	});

	describe("when a resource is gone again as soon as it is created", () => {
		let server: FakeServer;
		let store: VanishingTopologyStore;

		beforeEach(() => {
			server = new FakeServer();
			store = new VanishingTopologyStore(
				server.state,
				fakeInstance(new FakeClock()),
			);
		});

		it("ends the topic as lost", async () => {
			const declared = await new Declarer(store).declare({
				topics: [orders],
				subscriptions: [],
			});

			expect(declared.endedTopics).toEqual([{ topic, reason: "lost" }]);
		});

		it("ends the subscription as lost, naming what was lost with its position", async () => {
			server.state.createTopic(topic);
			store.losePositionCreates(["parking"]);

			const declared = await new Declarer(store).declare({
				topics: [orders],
				subscriptions: [charge],
			});

			expect(declared.ended).toEqual([
				{ subscription: charge, ending: { reason: "lost", lost: ["parking"] } },
			]);
		});
	});

	describe("when a recorded topic has no stream", () => {
		let server: FakeServer;
		let store: FakeTopologyStore;

		beforeEach(() => {
			server = new FakeServer();
			store = new FakeTopologyStore(
				server.state,
				fakeInstance(new FakeClock()),
			);
			recordTopic(server, topic, 60_000);
		});

		it("ends the topic as lost on a verify", async () => {
			const declared = await new Declarer(store)
				.rulesToStart("verify")
				.apply({ topics: [orders], subscriptions: [] });

			expect(declared.endedTopics).toEqual([{ topic, reason: "lost" }]);
		});

		it("ends a new subscription of the topic as lost too, recording no entry for it", async () => {
			const declared = await new Declarer(store).declare({
				topics: [orders],
				subscriptions: [broadcast],
			});

			const entry = server.state.readEntry({
				kind: "subscription",
				subscription: broadcast,
			});

			expect({ ended: declared.ended, entry }).toEqual({
				ended: [
					{
						subscription: broadcast,
						ending: { reason: "lost", lost: ["messages"] },
					},
				],
				entry: { kind: "absent" },
			});
		});
	});

	describe("when the broker refuses to create a topic's stream", () => {
		it("rejects with the refusal instead of reporting the topic lost", async () => {
			const refusal = new TopologyWriteRefusedError("memory");
			const store = refusingWrites(new FakeServerState(), refusal);

			const rejection = await rejectionOf(
				new Declarer(store).declare({ topics: [orders], subscriptions: [] }),
			);

			expect(rejection).toBe(refusal);
		});
	});

	describe("when it recreates a topic", () => {
		const declaration = { topics: [orders], subscriptions: [] };

		it("rejects with the failure of the read that looks for its owner", async () => {
			const failure = new TopologyReadRefusedError("disconnected");
			const store = new GatedTopologyStore(
				new FakeServerState(),
				fakeInstance(new FakeClock()),
			);
			store.failNextRead(failure);

			const rejection = await rejectionOf(
				new Declarer(store).declare(declaration, { recreate: declaration }),
			);

			expect(rejection).toBe(failure);
		});

		it("rejects with the refusal of the write that makes its retired entry active", async () => {
			const refusal = new TopologyWriteRefusedError("permission");
			const server = new FakeServer();
			recordTopic(server, topic, 60_000);
			retireTopic(server, "orders");

			const rejection = await rejectionOf(
				new Declarer(refusingWrites(server.state, refusal)).declare(
					declaration,
					{
						recreate: declaration,
					},
				),
			);

			expect(rejection).toBe(refusal);
		});
	});
});
