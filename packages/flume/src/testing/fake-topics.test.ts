import { beforeEach, describe, expect, it } from "bun:test";

import { EventId, Retention, Topic } from "../index";
import { connectedBroker } from "../test-support/connected-broker";
import { ordersOwnedBy } from "../test-support/orders-owned-by";
import { ordersSubscription } from "../test-support/orders-subscription";
import { publishOrders } from "../test-support/publish-orders";
import { RecordingMember } from "../test-support/recording-member";
import { FakeBroker } from "./fake-broker";
import { FakeClock } from "./fake-clock";
import { FakeServer } from "./fake-server";
import { FakeTopics } from "./fake-topics";

const orders = new Topic("orders");
const twoBytes = Retention.window({ maxAgeMs: 60_000, maxBytes: 2 });
const drifted = { field: "max_msgs", declared: -1, actual: 10 };

describe(FakeTopics, () => {
	let clock: FakeClock;
	let server: FakeServer;
	let broker: FakeBroker;

	beforeEach(async () => {
		clock = new FakeClock();
		server = new FakeServer();
		broker = await connectedBroker(server, { clock });
	});

	it("reads a seeded setting as declared once the topic is reconciled", async () => {
		const [declaration] = ordersOwnedBy("billing", 60_000).topics;
		server.state.seedTopic(orders, [drifted]);

		await broker.topology.reconcileTopic(declaration);

		expect(await broker.topology.inspectTopic(declaration)).toEqual({
			kind: "present",
			settings: [{ ...drifted, actual: drifted.declared }],
		});
	});

	it("gives a seeded topic the retention it is created with", async () => {
		server.state.seedTopic(orders, [drifted]);
		server.state.createTopic(
			orders,
			Retention.untilAcknowledged({ maxAgeMs: 60_000 }),
		);
		await RecordingMember.join(broker, ordersSubscription("charge"));

		await publishOrders(broker, 1);
		await broker.idle();

		expect(server.state.topicLength(orders)).toBe(0);
	});

	it("takes a body over a byte limit it cannot enforce", () => {
		const uncapped = new FakeServer({ capsTopicBytes: false });
		uncapped.state.createTopic(orders, twoBytes);

		expect(uncapped.state.isFull(orders, Uint8Array.of(1, 2, 3))).toBe(false);
	});

	it("gives a topic created again after its deletion its new retention", async () => {
		server.state.createTopic(orders, Retention.window({ maxAgeMs: 60_000 }));
		server.state.deleteTopic(orders);
		server.state.createTopic(
			orders,
			Retention.untilAcknowledged({ maxAgeMs: 60_000 }),
		);
		await RecordingMember.join(broker, ordersSubscription("charge"));

		await publishOrders(broker, 1);
		await broker.idle();

		expect(server.state.topicLength(orders)).toBe(0);
	});

	it("takes a body that fills its byte limit exactly", () => {
		server.state.createTopic(orders, twoBytes);

		expect(server.state.isFull(orders, Uint8Array.of(1, 2))).toBe(false);
	});

	it("counts an event as stored until its deduplication window ends", () => {
		const topics = new FakeTopics({ capsBytes: true, capsEntries: true });
		const eventId = new EventId({ producer: "billing", value: "order-42" });

		topics.markStored(orders, eventId, 100);

		expect([
			topics.storedWithinWindow(orders, eventId, 99),
			topics.storedWithinWindow(orders, eventId, 100),
		]).toEqual([true, false]);
	});

	it("keeps in a sweep a message stored at the cutoff", async () => {
		server.state.createTopic(orders, Retention.window({ maxAgeMs: 60_000 }));
		await publishOrders(broker, 1);

		server.state.sweep(orders, clock.now().getTime());

		expect(server.state.topicLength(orders)).toBe(1);
	});

	describe("when the topic is created", () => {
		it("keeps a seeded setting as it is", async () => {
			const [declaration] = ordersOwnedBy("billing", 60_000).topics;
			server.state.seedTopic(orders, [drifted]);

			await broker.topology.createTopic(declaration);

			expect(await broker.topology.inspectTopic(declaration)).toEqual({
				kind: "present",
				settings: [drifted],
			});
		});
	});

	describe("when a body is over a byte limit it enforces", () => {
		it("refuses it", () => {
			server.state.createTopic(orders, twoBytes);

			expect(server.state.isFull(orders, Uint8Array.of(1, 2, 3))).toBe(true);
		});
	});

	describe("when the messages it holds leave a body no room under its byte limit", () => {
		it("refuses the body", async () => {
			server.state.createTopic(orders, twoBytes);
			await publishOrders(broker, 1, 2);

			expect(server.state.isFull(orders, Uint8Array.of(3))).toBe(true);
		});
	});
});
