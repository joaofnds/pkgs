import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type DeliveredMessage } from "../adapter";
import { DEFAULT_LEASE_MS } from "../domain/subscription";
import { DeliveryMode, EventId, Retention, Topic } from "../index";
import { acks } from "../test-support/acks";
import { billingSubscription } from "../test-support/billing-subscription";
import { connectedBroker } from "../test-support/connected-broker";
import { consumeDeclared } from "../test-support/consume-declared";
import { holds } from "../test-support/holds";
import { nacksAttempt } from "../test-support/nacks-attempt";
import { nextTurn } from "../test-support/next-turn";
import { ordersSubscription } from "../test-support/orders-subscription";
import { publishOrders } from "../test-support/publish-orders";
import { RecordingMember } from "../test-support/recording-member";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { windowSweep } from "../test-support/window-sweep";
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
	let clock: FakeClock;
	let server: FakeServer;
	let broker: FakeBroker;
	let delivered: DeliveredMessage[];

	beforeEach(async () => {
		clock = new FakeClock();
		server = new FakeServer();
		server.state.createTopic(orders);
		broker = await connectedBroker(server, { clock });
		delivered = [];
		await consumeDeclared(broker, sub, async (msg) => {
			delivered.push(msg);
		});
	});

	describe("when routing what is published to a live topic", () => {
		let held: PromiseWithResolvers<void>;

		beforeEach(() => {
			held = Promise.withResolvers<void>();
		});

		afterEach(() => held.resolve());

		it("delivers a published message to the topic's consumer as attempt 1", async () => {
			await broker.publish(sub.topic, Uint8Array.of(7), eventId);

			expect(
				delivered.map((msg) => [msg.topic.name, msg.body, msg.deliveryCount]),
			).toEqual([["user.created", Uint8Array.of(7), 1]]);
		});

		it("keeps for a position what is published before its first consumer joins", async () => {
			const audit = ordersSubscription("audit");
			broker.server.createPosition(audit, "new");
			await publishOrders(broker, 1);

			const late = await RecordingMember.join(broker, audit);
			await broker.idle();

			expect(late.attempts()).toEqual([[1, 1]]);
		});

		it("keeps for a broadcast position what is published before its consumer joins", async () => {
			const broadcast = ordersSubscription("refresh-cache", {
				delivery: DeliveryMode.Broadcast,
			});
			await broker.topology.createPosition(broadcast, "new");
			await publishOrders(broker, 1);

			const late = await RecordingMember.join(broker, broadcast);
			await broker.idle();

			expect(late.attempts()).toEqual([[1, 1]]);
		});

		it("delivers every message to each subscription of the topic", async () => {
			const charge = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
			);
			const audit = await RecordingMember.join(
				broker,
				ordersSubscription("audit"),
			);

			await publishOrders(broker, 1, 2);
			await broker.idle();

			expect(charge.attempts()).toEqual([
				[1, 1],
				[2, 1],
			]);
			expect(audit.attempts()).toEqual([
				[1, 1],
				[2, 1],
			]);
		});

		it("leaves undelivered what was published before the subscription's first consumer", async () => {
			await publishOrders(broker, 1);

			const charge = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
			);
			await broker.idle();

			expect(charge.seen).toEqual([]);
		});

		it("keeps what is published while the subscription has no consumer for its next one", async () => {
			const first = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
			);
			await first.stop();
			await publishOrders(broker, 1);

			const next = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
			);
			await broker.idle();

			expect(first.seen).toEqual([]);
			expect(next.attempts()).toEqual([[1, 1]]);
		});

		it("passes over a member holding a delivery for an idle member", async () => {
			const holding = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
				holds,
			);
			const idle = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
			);

			await publishOrders(broker, 1, 2);
			await broker.idle();

			expect(holding.attempts()).toEqual([[1, 1]]);
			expect(idle.attempts()).toEqual([[2, 1]]);
		});

		it("holds a message back until a running callback frees one of its member's slots", async () => {
			const callback = Promise.withResolvers<void>();
			const busy = await RecordingMember.join(
				broker,
				ordersSubscription("charge", { slots: 1 }),
				() => callback.promise,
			);
			await publishOrders(broker, 1, 2);
			await nextTurn();
			const whileRunning = busy.attempts();

			callback.resolve();
			await broker.idle();

			expect(whileRunning).toEqual([[1, 1]]);
			expect(busy.attempts()).toEqual([
				[1, 1],
				[2, 1],
			]);
		});

		it("takes the next message once a callback acknowledged, though it still runs", async () => {
			const busy = await RecordingMember.join(
				broker,
				ordersSubscription("charge", { slots: 1 }),
				async (msg) => {
					await msg.ack();
					await held.promise;
				},
			);

			await publishOrders(broker, 1, 2);
			await nextTurn();

			expect(busy.attempts()).toEqual([
				[1, 1],
				[2, 1],
			]);
		});

		it("bounds each member by its own subscription's slots", async () => {
			const one = await RecordingMember.join(
				broker,
				ordersSubscription("charge", { slots: 1 }),
				() => held.promise,
			);
			await publishOrders(broker, 1, 2, 3, 4);
			await nextTurn();

			const three = await RecordingMember.join(
				broker,
				ordersSubscription("charge", { slots: 3 }),
				() => held.promise,
			);
			await nextTurn();

			expect(one.attempts()).toEqual([[1, 1]]);
			expect(three.attempts()).toEqual([
				[2, 1],
				[3, 1],
				[4, 1],
			]);
		});

		it("redelivers a nacked message as the next attempt", async () => {
			const charge = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
				nacksAttempt(1, { delayMs: 0, otherwise: acks }),
			);

			await publishOrders(broker, 1);
			await broker.idle();

			expect(charge.attempts()).toEqual([
				[1, 1],
				[1, 2],
			]);
		});

		it("ends a member's stop only once the deliveries it holds return", async () => {
			const holding = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
				() => held.promise,
			);
			await publishOrders(broker, 1);

			const stopping = holding.stop();

			expect(await settlesWithinATurn(stopping)).toBe(false);
		});

		it("hands a stopping member nothing more", async () => {
			const holding = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
				() => held.promise,
			);
			await publishOrders(broker, 1);
			void holding.stop();

			await publishOrders(broker, 2);
			await nextTurn();

			expect(holding.attempts()).toEqual([[1, 1]]);
		});

		it("resolves idle only once every delivery callback has finished", async () => {
			await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
				() => held.promise,
			);
			await publishOrders(broker, 1);

			const idle = broker.idle();
			await nextTurn();
			const whileRunning = await settlesWithinATurn(idle);
			held.resolve();
			await idle;

			expect(whileRunning).toBe(false);
		});

		describe("when every subscription settles what a topic holds", () => {
			const charge = ordersSubscription("charge");
			const audit = ordersSubscription("audit");

			it("removes the message from an untilAcknowledged topic", async () => {
				server.state.reconcileTopic(
					orders,
					Retention.untilAcknowledged({ maxAgeMs: 60_000 }),
				);
				await RecordingMember.join(broker, charge);
				await RecordingMember.join(broker, audit);

				await publishOrders(broker, 1);
				await broker.idle();

				expect(broker.server.topicLength(orders)).toBe(0);
			});

			it("keeps the message on an untilAcknowledged topic while one subscription holds it", async () => {
				server.state.reconcileTopic(
					orders,
					Retention.untilAcknowledged({ maxAgeMs: 60_000 }),
				);
				await RecordingMember.join(broker, charge);
				await RecordingMember.join(broker, audit, holds);

				await publishOrders(broker, 1);
				await broker.idle();

				expect(broker.server.topicLength(orders)).toBe(1);
			});

			it("keeps the message on a window topic", async () => {
				server.state.reconcileTopic(
					orders,
					Retention.window({ maxAgeMs: 60_000 }),
				);
				await RecordingMember.join(broker, charge);
				await RecordingMember.join(broker, audit);

				await publishOrders(broker, 1);
				await broker.idle();

				expect(broker.server.topicLength(orders)).toBe(1);
			});
		});

		describe("when a sweep removes a message no member took", () => {
			it("delivers it to no member", async () => {
				const charge = ordersSubscription("charge");
				server.state.createPosition(charge, "new");
				await publishOrders(broker, 1);

				await broker.retention.sweep(
					windowSweep(orders, clock.now().getTime() + 1),
				);
				const late = await RecordingMember.join(broker, charge);
				await broker.idle();

				expect(late.attempts()).toEqual([]);
			});
		});

		describe("when a sweep removes a message a member holds", () => {
			it("redelivers it no more once the member hands it back", async () => {
				const charge = await RecordingMember.join(
					broker,
					ordersSubscription("charge"),
					async (msg) => {
						await held.promise;
						await nacksAttempt(1, { delayMs: 0, otherwise: acks })(msg);
					},
				);
				await publishOrders(broker, 1);

				await broker.retention.sweep(
					windowSweep(orders, clock.now().getTime() + 1),
				);
				held.resolve();
				await broker.idle();

				expect(charge.attempts()).toEqual([[1, 1]]);
			});
		});

		describe("when the next delivery is lost in transit", () => {
			it("hands the delivery to no member", async () => {
				const charge = await RecordingMember.join(
					broker,
					ordersSubscription("charge"),
				);
				broker.loseNextDelivery();

				await publishOrders(broker, 1);
				await broker.idle();

				expect(charge.attempts()).toEqual([]);
			});

			it("keeps the member's slot free for the next delivery", async () => {
				const charge = await RecordingMember.join(
					broker,
					ordersSubscription("charge", { slots: 1 }),
					holds,
				);
				broker.loseNextDelivery();

				await publishOrders(broker, 1, 2);
				await broker.idle();

				expect(charge.attempts()).toEqual([[2, 1]]);
			});

			it("delivers it as the next attempt once its lease ends", async () => {
				const charge = await RecordingMember.join(
					broker,
					ordersSubscription("charge"),
				);
				broker.loseNextDelivery();
				await publishOrders(broker, 1);
				await broker.idle();

				clock.advance(DEFAULT_LEASE_MS);
				await broker.idle();

				expect(charge.attempts()).toEqual([[1, 2]]);
			});
		});
	});
});
