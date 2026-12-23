import { beforeEach, describe, expect, it } from "bun:test";
import { Retention, Topic } from "../index";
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
const drifted = { field: "max_msgs", declared: -1, actual: 10 };

describe(FakeTopics, () => {
	let server: FakeServer;
	let broker: FakeBroker;

	beforeEach(async () => {
		server = new FakeServer();
		broker = await connectedBroker(server, { clock: new FakeClock() });
	});

	it("reads a seeded setting as declared once the topic is reconciled", async () => {
		const [declaration] = ordersOwnedBy("billing", 60_000).topics;
		server.seedTopic(orders, [drifted]);

		await broker.topology.reconcileTopic(declaration);

		expect(await broker.topology.inspectTopic(declaration)).toEqual({
			kind: "present",
			settings: [{ ...drifted, actual: drifted.declared }],
		});
	});

	it("keeps a seeded setting as it is when the topic is created", async () => {
		const [declaration] = ordersOwnedBy("billing", 60_000).topics;
		server.seedTopic(orders, [drifted]);

		await broker.topology.createTopic(declaration);

		expect(await broker.topology.inspectTopic(declaration)).toEqual({
			kind: "present",
			settings: [drifted],
		});
	});

	it("gives a seeded topic the retention it is created with", async () => {
		server.seedTopic(orders, [drifted]);
		server.createTopic(
			orders,
			Retention.untilAcknowledged({ maxAgeMs: 60_000 }),
		);
		await RecordingMember.join(broker, ordersSubscription("charge"));

		await publishOrders(broker, 1);
		await broker.idle();

		expect(server.topicLength(orders)).toBe(0);
	});
});
