import { beforeEach, describe, expect, it } from "bun:test";
import { type DeliveredMessage } from "../adapter";
import {
	EventId,
	PublishRefusedError,
	PublishRejectedError,
	Topic,
} from "../index";
import { anError } from "../test-support/an-error";
import { billingSubscription } from "../test-support/billing-subscription";
import { connectedBroker } from "../test-support/connected-broker";
import { consumeDeclared } from "../test-support/consume-declared";
import { ordersSubscription } from "../test-support/orders-subscription";
import { placedOrders } from "../test-support/placed-orders";
import { rejectionOf } from "../test-support/rejection-of";
import { FakeBroker } from "./fake-broker";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
import { FakeClock } from "./fake-clock";
import { FakeDeliveredMessage } from "./fake-delivered-message";
import { FakeServer } from "./fake-server";

const unbounded = new AbortController().signal;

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
		broker = await connectedBroker(server, { clock });
		delivered = [];
		await consumeDeclared(broker, sub, async (msg) => {
			delivered.push(msg);
		});
	});

	it("dials no more once it is connected", () => {
		expect(broker.dialling).toBe(false);
	});

	it("delivers a fresh message with delivery count 1", async () => {
		await broker.deliverFresh(sub, { id: "1", body: new Uint8Array() });

		expect(delivered[0].deliveryCount).toBe(1);
	});

	it("redelivers with the supplied count", async () => {
		await broker.redeliver(sub, { id: "1", body: new Uint8Array(), count: 3 });

		expect(delivered[0].deliveryCount).toBe(3);
	});

	it("redelivers an earlier delivery with the time it was stored", async () => {
		const fresh = await broker.deliverFresh(sub, {
			id: "1",
			body: new Uint8Array(),
		});
		clock.advance(1_000);

		const repeated = await broker.redeliver(sub, {
			id: "1",
			body: new Uint8Array(),
			count: 2,
		});

		expect(repeated.storedAtServerMs).toBe(fresh.storedAtServerMs);
	});

	it("records the deliveries a test makes itself", async () => {
		const fresh = await broker.deliverFresh(sub, {
			id: "1",
			body: new Uint8Array(),
		});
		const repeated = await broker.redeliver(sub, {
			id: "2",
			body: new Uint8Array(),
			count: 3,
		});

		expect(broker.deliveries).toEqual([fresh, repeated]);
	});

	it("marks a delivery invalid as an adapter marks one it cannot read", async () => {
		const invalidFrame = { cause: new Error("frame too large") };

		await broker.deliverFresh(sub, {
			id: "1",
			body: new Uint8Array(),
			invalidFrame,
		});

		expect(delivered[0].invalidFrame).toBe(invalidFrame);
	});

	it("reports a running consumer as consuming", () => {
		expect(broker.isConsuming(sub)).toBe(true);
	});

	it("reports a stopped consumer as no longer consuming", async () => {
		const audit = ordersSubscription("audit");
		const running = await consumeDeclared(broker, audit, async () => {});

		await running.stop();

		expect(broker.isConsuming(audit)).toBe(false);
	});

	it("records every published message", async () => {
		server.state.createTopic(new Topic("a"));
		server.state.createTopic(new Topic("b"));

		await broker.publish(new Topic("a"), new Uint8Array([1]), eventId);
		await broker.publish(new Topic("b"), new Uint8Array([2]), eventId);

		expect(
			broker.published.map(({ topic, body }) => [topic.name, body]),
		).toEqual([
			["a", Uint8Array.of(1)],
			["b", Uint8Array.of(2)],
		]);
	});

	it("finds the published messages of one topic", async () => {
		server.state.createTopic(new Topic("a"));
		server.state.createTopic(new Topic("b"));
		await broker.publish(new Topic("a"), new Uint8Array([1]), eventId);
		await broker.publish(new Topic("b"), new Uint8Array([2]), eventId);

		expect(broker.publishedTo("b").map(({ body }) => body)).toEqual([
			Uint8Array.of(2),
		]);
	});

	it("reads what a typed topic was sent", async () => {
		server.state.createTopic(new Topic("orders"));
		await broker.publish(new Topic("orders"), Uint8Array.of(1), eventId);

		expect(broker.publishedTo(placedOrders)).toHaveLength(1);
	});

	describe("when a member stops holding a delivery", () => {
		let old: FakeDeliveredMessage;
		let fresh: FakeDeliveredMessage;

		beforeEach(async () => {
			const member = await consumeDeclared(broker, sub, async () => {});

			old = await broker.deliverFresh(sub, { id: "1", body: new Uint8Array() });
			await member.stop();
			fresh = await broker.redeliver(sub, {
				id: "1",
				body: new Uint8Array(),
				count: 2,
			});
		});

		it("parks nothing for the stopped member, which finds the delivery fenced", async () => {
			expect(await old.park(old.body, unbounded)).toBe("fenced");
			expect(broker.server.parkedBy(sub)).toHaveLength(0);
		});

		it("accepts an acknowledgement from the stopped member", async () => {
			await old.ack();

			expect(old.acked).toBe(true);
		});

		it("parks the current delivery", async () => {
			await fresh.park(Uint8Array.of(7), unbounded);

			expect(broker.server.parkedBy(sub)).toEqual([Uint8Array.of(7)]);
		});
	});

	describe("when a test makes a settlement fail", () => {
		it("rejects a hand-back with the seeded error", async () => {
			const refusal = new Error("nack unconfirmed");
			broker.failHandBacksWith(refusal);
			await broker.deliverFresh(sub, { id: "1", body: new Uint8Array() });

			expect(await rejectionOf(delivered[0].nack(0))).toBe(refusal);
		});

		it("rejects an acknowledgement with the seeded error, leaving the message unacked", async () => {
			const seeded = new Error("ack rejected");
			broker.failAcksWith(seeded);

			const msg = await broker.deliverFresh(sub, {
				id: "1",
				body: new Uint8Array(),
			});

			expect(await rejectionOf(msg.ack())).toBe(seeded);
			expect(msg.acked).toBe(false);
		});

		it("rejects a parking with the seeded error, leaving the message unparked", async () => {
			const seeded = new Error("parking refused");
			broker.failParksWith(seeded);

			const msg = await broker.deliverFresh(sub, {
				id: "1",
				body: new Uint8Array(),
			});

			expect(await rejectionOf(msg.park(msg.body, unbounded))).toBe(seeded);
			expect(broker.server.parkedBy(sub)).toHaveLength(0);
		});
	});

	describe("when a test makes a delivery no server would", () => {
		it("refuses a redelivery with a fresh-delivery count", async () => {
			expect(
				await rejectionOf(
					broker.redeliver(sub, { id: "1", body: new Uint8Array(), count: 1 }),
				),
			).toEqual(
				anError(FakeBrokerMisuseError, {
					misuse: "fresh-redelivery-count",
					subject: sub.key(),
				}),
			);
		});

		it("refuses one to a subscription with no consumer", async () => {
			const other = ordersSubscription("other");

			expect(
				await rejectionOf(
					broker.deliverFresh(other, { id: "1", body: new Uint8Array() }),
				),
			).toEqual(
				anError(FakeBrokerMisuseError, {
					misuse: "unregistered-consumer",
					subject: other.key(),
				}),
			);
		});

		it("refuses one while its connection is dropped", async () => {
			broker.dropConnection();

			const refusal = await rejectionOf(
				broker.deliverFresh(sub, { id: "1", body: new Uint8Array() }),
			);

			expect(refusal).toEqual(
				anError(FakeBrokerMisuseError, {
					misuse: "delivered-while-disconnected",
					subject: sub.key(),
				}),
			);
		});

		it("refuses one to a stopped consumer", async () => {
			const audit = ordersSubscription("audit");
			const running = await consumeDeclared(broker, audit, async () => {});
			await running.stop();

			expect(
				await rejectionOf(
					broker.deliverFresh(audit, { id: "1", body: new Uint8Array() }),
				),
			).toEqual(
				anError(FakeBrokerMisuseError, {
					misuse: "stopped-consumer",
					subject: audit.key(),
				}),
			);
		});
	});

	describe("when a topic was never created", () => {
		it("rejects a publish to it as lost", async () => {
			const publishing = broker.publish(
				new Topic("a"),
				new Uint8Array([1]),
				eventId,
			);

			expect(await rejectionOf(publishing)).toEqual(
				anError(PublishRejectedError, {
					reason: "lost",
					topic: "a",
					eventId: eventId.value,
				}),
			);
		});
	});

	describe("when a test makes publishes fail", () => {
		it("refuses one with the seeded cause, the topic and the event id, recording nothing", async () => {
			broker.refusePublishes("disconnected");

			const publishing = broker.publish(
				new Topic("a"),
				new Uint8Array([1]),
				eventId,
			);

			expect(await rejectionOf(publishing)).toEqual(
				anError(PublishRefusedError, {
					reason: "disconnected",
					topic: "a",
					eventId: eventId.value,
				}),
			);
			expect(broker.published).toHaveLength(0);
		});

		it("rejects one with the seeded cause, the topic and the event id, recording nothing", async () => {
			broker.rejectPublishes("not-declared");

			const publishing = broker.publish(
				new Topic("a"),
				new Uint8Array([1]),
				eventId,
			);

			expect(await rejectionOf(publishing)).toEqual(
				anError(PublishRejectedError, {
					reason: "not-declared",
					topic: "a",
					eventId: eventId.value,
				}),
			);
			expect(broker.published).toHaveLength(0);
		});
	});
});
