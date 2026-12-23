import { beforeEach, describe, expect, it } from "bun:test";
import {
	type DeliveredMessage,
	EventId,
	ParkingAddress,
	PublishRefusedError,
	PublishRejectedError,
	Topic,
} from "../index";
import { anError } from "../test-support/an-error";
import { billingSubscription } from "../test-support/billing-subscription";
import { connectedBroker } from "../test-support/connected-broker";
import { ordersSubscription } from "../test-support/orders-subscription";
import { rejectionOf } from "../test-support/rejection-of";
import { consume } from "./consume";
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
		await consume(broker, sub, async (msg) => {
			delivered.push(msg);
		});
	});

	it("delivers a fresh message with delivery count 1", async () => {
		await broker.deliverFresh(sub, { id: "1", body: new Uint8Array() });

		expect(delivered[0].deliveryCount).toBe(1);
	});

	it("redelivers with the supplied count", async () => {
		await broker.redeliver(sub, { id: "1", body: new Uint8Array(), count: 3 });

		expect(delivered[0].deliveryCount).toBe(3);
	});

	it("reports a running consumer as consuming", () => {
		expect(broker.isConsuming(sub)).toBe(true);
	});

	it("reports a stopped consumer as no longer consuming", async () => {
		const audit = ordersSubscription("audit");
		const running = await consume(broker, audit, async () => {});

		await running.stop();

		expect(broker.isConsuming(audit)).toBe(false);
	});

	describe("when a member stops holding a delivery", () => {
		const parking = sub.parkingAddress();
		let old: FakeDeliveredMessage;
		let fresh: FakeDeliveredMessage;

		beforeEach(async () => {
			const member = await consume(broker, sub, async () => {});

			old = await broker.deliverFresh(sub, { id: "1", body: new Uint8Array() });
			await member.stop();
			fresh = await broker.redeliver(sub, {
				id: "1",
				body: new Uint8Array(),
				count: 2,
			});
		});

		it("parks nothing for the stopped member, which finds the delivery fenced", async () => {
			expect(await old.park(parking, old.body, unbounded)).toBe("fenced");
			expect(broker.publishedTo(parking)).toHaveLength(0);
		});

		it("accepts an acknowledgement from the stopped member", async () => {
			await old.ack();

			expect(old.acked).toBe(true);
		});

		it("refuses parking at another subscription's address", async () => {
			const foreign = new ParkingAddress({
				topic: sub.topic,
				namespace: "billing",
				subscription: "another",
			});

			expect(
				await rejectionOf(fresh.park(foreign, fresh.body, unbounded)),
			).toEqual(
				anError(FakeBrokerMisuseError, {
					misuse: "foreign-parking-destination",
				}),
			);
			expect(broker.publishedTo(foreign)).toHaveLength(0);
		});

		it("parks the current delivery", async () => {
			await fresh.park(parking, fresh.body, unbounded);

			expect(broker.publishedTo(parking)).toHaveLength(1);
		});
	});

	it("refuses a redelivery with a fresh-delivery count", async () => {
		expect(
			await rejectionOf(
				broker.redeliver(sub, { id: "1", body: new Uint8Array(), count: 1 }),
			),
		).toEqual(
			anError(FakeBrokerMisuseError, { misuse: "fresh-redelivery-count" }),
		);
	});

	it("refuses to deliver to a subscription with no consumer", async () => {
		const other = ordersSubscription("other");

		expect(
			await rejectionOf(
				broker.deliverFresh(other, { id: "1", body: new Uint8Array() }),
			),
		).toEqual(
			anError(FakeBrokerMisuseError, { misuse: "unregistered-consumer" }),
		);
	});

	it("refuses to deliver while its connection is dropped", async () => {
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

	it("refuses to deliver to a stopped consumer", async () => {
		const audit = ordersSubscription("audit");
		const running = await consume(broker, audit, async () => {});
		await running.stop();

		expect(
			await rejectionOf(
				broker.deliverFresh(audit, { id: "1", body: new Uint8Array() }),
			),
		).toEqual(anError(FakeBrokerMisuseError, { misuse: "stopped-consumer" }));
	});

	it("fails delivered acks with the seeded error, leaving the message unacked", async () => {
		const seeded = new Error("ack rejected");
		broker.failAcksWith(seeded);

		const msg = await broker.deliverFresh(sub, {
			id: "1",
			body: new Uint8Array(),
		});

		expect(await rejectionOf(msg.ack())).toBe(seeded);
		expect(msg.acked).toBe(false);
	});

	it("fails delivered parks with the seeded error, leaving the message unparked", async () => {
		const seeded = new Error("parking refused");
		broker.failParksWith(seeded);

		const msg = await broker.deliverFresh(sub, {
			id: "1",
			body: new Uint8Array(),
		});

		expect(
			await rejectionOf(msg.park(sub.parkingAddress(), msg.body, unbounded)),
		).toBe(seeded);
		expect(broker.publishedTo(sub.parkingAddress())).toHaveLength(0);
	});

	it("records every published message", async () => {
		await broker.publish(new Topic("a"), new Uint8Array([1]), eventId);
		await broker.publish(new Topic("b"), new Uint8Array([2]), eventId);

		expect(broker.published).toHaveLength(2);
	});

	it("finds the published messages of one topic", async () => {
		await broker.publish(new Topic("a"), new Uint8Array([1]), eventId);
		await broker.publish(new Topic("b"), new Uint8Array([2]), eventId);

		expect(broker.publishedTo("b")).toHaveLength(1);
	});

	it("refuses publishes with the seeded cause and the event id, recording nothing", async () => {
		broker.refusePublishes("disconnected");

		const publishing = broker.publish(
			new Topic("a"),
			new Uint8Array([1]),
			eventId,
		);

		expect(await rejectionOf(publishing)).toEqual(
			anError(PublishRefusedError, {
				reason: "disconnected",
				eventId,
			}),
		);
		expect(broker.published).toHaveLength(0);
	});

	it("rejects publishes with the seeded cause and the event id, recording nothing", async () => {
		broker.rejectPublishes("not-declared");

		const publishing = broker.publish(
			new Topic("a"),
			new Uint8Array([1]),
			eventId,
		);

		expect(await rejectionOf(publishing)).toEqual(
			anError(PublishRejectedError, {
				reason: "not-declared",
				eventId,
			}),
		);
		expect(broker.published).toHaveLength(0);
	});
});
