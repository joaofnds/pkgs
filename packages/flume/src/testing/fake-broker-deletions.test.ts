import { beforeEach, describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	EventId,
	PublishRejectedError,
	Retention,
	Topic,
	TopologyLostError,
} from "../index";
import { billingSubscription } from "../test-support/billing-subscription";
import { confirmHeld } from "../test-support/confirm-held";
import { connectedBroker } from "../test-support/connected-broker";
import { consumeDeclared } from "../test-support/consume-declared";
import { holds } from "../test-support/holds";
import { ordersSubscription } from "../test-support/orders-subscription";
import { publishOrders } from "../test-support/publish-orders";
import { RecordingMember } from "../test-support/recording-member";
import { rejectionOf } from "../test-support/rejection-of";
import { windowSweep } from "../test-support/window-sweep";
import { consume } from "./consume";
import { consumerTerms } from "./consumer-terms";
import { FakeBroker } from "./fake-broker";
import { FakeClock } from "./fake-clock";
import { FakeServer } from "./fake-server";

const orders = new Topic("orders");

describe(FakeBroker, () => {
	const sub = billingSubscription({
		topic: "user.created",
		name: "send-email",
	});
	const eventId = new EventId({ producer: "billing", value: "order-42" });
	const lost = {
		status: "terminal",
		reason: "lost",
		cause: expect.any(TopologyLostError),
	} as const;
	let clock: FakeClock;
	let server: FakeServer;
	let broker: FakeBroker;

	beforeEach(async () => {
		clock = new FakeClock();
		server = new FakeServer();
		broker = await connectedBroker(server, { clock });
		await consumeDeclared(broker, sub, async () => {});
	});

	describe("when flume deletes a topic", () => {
		it("keeps no gap totals of its subscriptions", async () => {
			const charge = ordersSubscription("charge");
			broker.server.createTopic(orders);
			broker.server.createPosition(charge, "new");
			await publishOrders(broker, 1);
			await broker.retention.sweep(
				windowSweep(orders, clock.now().getTime() + 1),
			);

			await broker.topology.deleteTopic(orders);

			expect(await broker.retention.gaps(orders)).toEqual([]);
		});

		it("keeps the gap totals of another topic's subscriptions", async () => {
			const charge = ordersSubscription("charge");
			broker.server.createTopic(orders);
			broker.server.createPosition(charge, "new");
			await publishOrders(broker, 1);
			await broker.retention.sweep(
				windowSweep(orders, clock.now().getTime() + 1),
			);

			await broker.topology.deleteTopic(sub.topic);

			expect(await broker.retention.gaps(orders)).toMatchObject([
				{ totals: { neverDelivered: { count: 1 } } },
			]);
		});
	});

	describe("when a resource is deleted outside flume", () => {
		it("ends each consumer of a deleted topic as lost", async () => {
			const charge = ordersSubscription("charge");
			const refund = ordersSubscription("refund");
			const charging = await consumeDeclared(broker, charge, async () => {});
			const refunding = await consumeDeclared(broker, refund, async () => {});

			broker.server.deleteTopic(orders);

			expect([charging.lifetime.state, refunding.lifetime.state]).toEqual([
				lost,
				lost,
			]);
		});

		it("leaves the consumers of another topic running", async () => {
			const other = await consumeDeclared(
				broker,
				ordersSubscription("charge"),
				async () => {},
			);

			broker.server.deleteTopic(sub.topic);

			expect(other.lifetime.state).toEqual({ status: "running" });
		});

		it("removes a deleted topic and its positions", () => {
			broker.server.createTopic(sub.topic);
			broker.server.createPosition(sub, "new");

			broker.server.deleteTopic(sub.topic);

			expect({
				topic: broker.server.inspectTopic(sub.topic),
				position: broker.server.inspectPosition(sub),
			}).toEqual({
				topic: { kind: "absent" },
				position: { kind: "absent", lost: ["messages"] },
			});
		});

		it("refuses a position on a deleted topic as lost", async () => {
			broker.server.deleteTopic(sub.topic);

			const error = await rejectionOf(
				broker.topology.createPosition(sub, "new"),
			);

			expect(error).toBeInstanceOf(TopologyLostError);
		});

		it("creates a position once a deleted topic is created again", async () => {
			broker.server.deleteTopic(sub.topic);
			broker.server.createTopic(sub.topic);

			await broker.topology.createPosition(sub, "new");

			expect(broker.server.inspectPosition(sub)).toEqual({
				kind: "present",
				settings: [],
			});
		});

		it("rejects a publish to a deleted topic as lost, recording nothing", async () => {
			broker.server.createTopic(orders);
			broker.server.deleteTopic(orders);

			const error = await rejectionOf(
				broker.publish(orders, Uint8Array.of(1), eventId),
			);

			expect([error, broker.publishedTo(orders)]).toEqual([
				new PublishRejectedError("lost", { topic: orders, eventId }),
				[],
			]);
		});

		it("accepts a publish to a deleted topic once it is created again", async () => {
			broker.server.createTopic(orders);
			broker.server.deleteTopic(orders);
			broker.server.createTopic(orders);

			await publishOrders(broker, 1);

			expect(broker.publishedTo(orders)).toHaveLength(1);
		});

		it("ends the consumers of a deleted position as lost", async () => {
			const lostConsumer = await consumeDeclared(
				broker,
				billingSubscription({ topic: "user.created", name: "charge" }),
				async () => {},
			);

			broker.server.deletePosition(
				billingSubscription({ topic: "user.created", name: "charge" }),
			);

			expect(lostConsumer.lifetime.state).toEqual(lost);
		});

		it("leaves the consumers of a deleted position's siblings running", async () => {
			const sibling = await consumeDeclared(
				broker,
				billingSubscription({ topic: "user.created", name: "audit" }),
				async () => {},
			);
			await consumeDeclared(
				broker,
				billingSubscription({ topic: "user.created", name: "charge" }),
				async () => {},
			);

			broker.server.deletePosition(
				billingSubscription({ topic: "user.created", name: "charge" }),
			);

			expect(sibling.lifetime.state).toEqual({ status: "running" });
		});

		it("rejects a held publish as lost once its topic is deleted", async () => {
			broker.server.createTopic(orders);
			broker.holdPublishes();
			const publishing = rejectionOf(
				broker.publish(orders, Uint8Array.of(1), eventId),
			);
			await broker.publishesHeld(1);
			broker.server.deleteTopic(orders);

			confirmHeld(broker);

			expect(await publishing).toEqual(
				new PublishRejectedError("lost", { topic: orders, eventId }),
			);
		});

		it("no longer consumes a deleted position", () => {
			broker.server.deletePosition(sub);

			expect(broker.isConsuming(sub)).toBe(false);
		});

		it("starts a recreated position without what the deleted one held", async () => {
			const charge = billingSubscription({
				topic: "user.created",
				name: "charge",
			});
			const first = await consumeDeclared(broker, charge, async () => {});
			await first.stop();
			await broker.publish(sub.topic, Uint8Array.of(1), eventId);
			broker.server.deletePosition(charge);

			const recreated = await RecordingMember.join(broker, charge, holds);

			expect(recreated.seen).toEqual([]);
		});

		it("removes a deleted position", () => {
			broker.server.createPosition(sub, "new");

			broker.server.deletePosition(sub);

			expect(broker.server.inspectPosition(sub)).toEqual({
				kind: "absent",
				lost: ["messages"],
			});
		});

		describe("when its position was deleted since it was prepared", () => {
			it("ends a consumer as lost once it activates", async () => {
				const charge = ordersSubscription("charge");
				broker.server.createTopic(orders);
				broker.server.createPosition(charge, "new");
				const prepared = await broker.prepare(
					charge,
					consumerTerms(charge),
					async () => {},
					new AbortController().signal,
				);
				broker.server.deletePosition(charge);

				await prepared.activate();

				expect(prepared.lifetime.state).toEqual(lost);
			});
		});
	});

	describe("when a position starts from what its topic retains", () => {
		const charge = billingSubscription({
			topic: "user.created",
			name: "charge",
		});

		it("offers what the topic holds", async () => {
			broker.server.createTopic(sub.topic);
			await broker.publish(sub.topic, Uint8Array.of(1), eventId);
			broker.server.createPosition(charge, "retained");

			const late = await RecordingMember.join(broker, charge, holds);

			expect(late.attempts()).toEqual([[1, 1]]);
		});

		it("owes a broadcast position nothing the topic holds", async () => {
			const broadcast = ordersSubscription("refresh-cache", {
				delivery: DeliveryMode.Broadcast,
			});
			broker.server.createTopic(orders, Retention.window({ maxAgeMs: 60_000 }));
			await publishOrders(broker, 1);
			await broker.topology.createPosition(broadcast, "retained");

			await broker.retention.sweep(
				windowSweep(orders, clock.now().getTime() + 1),
			);

			expect(await broker.retention.gaps(orders)).toMatchObject([
				{ totals: { neverDelivered: { count: 0 } } },
			]);
		});

		it("offers nothing a deleted topic held once it is created again", async () => {
			broker.server.createTopic(sub.topic);
			await broker.publish(sub.topic, Uint8Array.of(1), eventId);
			broker.server.deleteTopic(sub.topic);
			broker.server.createTopic(sub.topic);
			broker.server.createPosition(charge, "retained");

			const late = await RecordingMember.join(broker, charge, holds);

			expect(late.attempts()).toEqual([]);
		});
	});

	describe("when a consumer activates before its position exists", () => {
		const charge = ordersSubscription("charge");

		it("ends the consumer as lost", async () => {
			const consumer = await consume(broker, charge, async () => {});

			expect(consumer.lifetime.state).toEqual(lost);
		});

		it("creates no position", async () => {
			await consume(broker, charge, async () => {});

			expect(broker.server.inspectPosition(charge).kind).toBe("absent");
		});

		describe("when the connection is down", () => {
			it("ends the consumer once the connection is restored", async () => {
				broker.dropConnection();
				const consumer = await consume(broker, charge, async () => {});
				const whileDropped = consumer.lifetime.state;

				broker.restoreConnection();

				expect([whileDropped, consumer.lifetime.state]).toEqual([
					{ status: "running" },
					lost,
				]);
			});
		});
	});
});
