import { beforeEach, describe, expect, it } from "bun:test";
import {
	type DeliveredMessage,
	DeliveryMode,
	EventId,
	ParkingAddress,
	PublishRefusedError,
	PublishRejectedError,
	RetryPolicy,
	Subscription,
	Topic,
} from "../index";
import { rejectionOf } from "../test-support/rejection-of";
import { FakeBroker } from "./fake-broker";
import { RecordingHandler } from "./recording-handler";

describe(FakeBroker, () => {
	const sub = new Subscription({
		topic: new Topic("user.created"),
		name: "send-email",
		handler: new RecordingHandler(),
		retry: new RetryPolicy({ maxAttempts: 1 }),
		delivery: DeliveryMode.Competing,
	});
	const eventId = new EventId({ producer: "billing", value: "order-42" });
	let broker: FakeBroker;
	let delivered: DeliveredMessage[];

	beforeEach(async () => {
		broker = new FakeBroker();
		delivered = [];
		await broker.consume(sub, async (msg) => {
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
		const audit = new Subscription({
			topic: new Topic("user.created"),
			name: "audit",
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery: DeliveryMode.Competing,
		});
		const running = await broker.consume(audit, async () => {});

		await running.stop();

		expect(broker.isConsuming(audit)).toBe(false);
	});

	it("refuses a replaced registration's parking and settlement", async () => {
		const old = await broker.deliverFresh(sub, {
			id: "1",
			body: new Uint8Array(),
		});
		await broker.consume(sub, async () => {});
		const fresh = await broker.redeliver(sub, {
			id: "1",
			body: new Uint8Array(),
			count: 2,
		});
		const parking = sub.parkingAddress();

		expect(await rejectionOf(old.park(parking, old.body))).toMatchObject({
			name: "SettlementUnconfirmedError",
		});
		expect(await rejectionOf(old.ack())).toMatchObject({
			name: "SettlementUnconfirmedError",
		});
		expect(broker.publishedTo(parking)).toHaveLength(0);
		const foreign = new ParkingAddress({
			topic: sub.topic,
			subscription: "another",
			delivery: DeliveryMode.Competing,
		});
		expect(await rejectionOf(fresh.park(foreign, fresh.body))).toMatchObject({
			name: "FakeBrokerMisuseError",
			misuse: "foreign-parking-destination",
		});
		expect(broker.publishedTo(foreign)).toHaveLength(0);
		await fresh.park(parking, fresh.body);
		await fresh.ack();

		expect(broker.publishedTo(parking)).toHaveLength(1);
		expect(old.acked).toBe(false);
		expect(fresh.acked).toBe(true);
	});

	it("refuses a redelivery with a fresh-delivery count", async () => {
		expect(
			await rejectionOf(
				broker.redeliver(sub, { id: "1", body: new Uint8Array(), count: 1 }),
			),
		).toMatchObject({
			name: "FakeBrokerMisuseError",
			misuse: "fresh-redelivery-count",
		});
	});

	it("refuses to deliver to a subscription with no consumer", async () => {
		const other = new Subscription({
			topic: new Topic("user.created"),
			name: "other",
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery: DeliveryMode.Competing,
		});

		expect(
			await rejectionOf(
				broker.deliverFresh(other, { id: "1", body: new Uint8Array() }),
			),
		).toMatchObject({
			name: "FakeBrokerMisuseError",
			misuse: "unregistered-consumer",
		});
	});

	it("refuses to deliver to a stopped consumer", async () => {
		const audit = new Subscription({
			topic: new Topic("user.created"),
			name: "audit",
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery: DeliveryMode.Competing,
		});
		const running = await broker.consume(audit, async () => {});
		await running.stop();

		expect(
			await rejectionOf(
				broker.deliverFresh(audit, { id: "1", body: new Uint8Array() }),
			),
		).toMatchObject({
			name: "FakeBrokerMisuseError",
			misuse: "stopped-consumer",
		});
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

	it("records every published message", async () => {
		await broker.publish(new Topic("a"), new Uint8Array([1]), eventId);
		await broker.publish(new Topic("b"), new Uint8Array([2]), eventId);

		expect(broker.published).toHaveLength(2);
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
			expect.objectContaining({
				constructor: PublishRefusedError,
				cause: "disconnected",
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
			expect.objectContaining({
				constructor: PublishRejectedError,
				cause: "not-declared",
				eventId,
			}),
		);
		expect(broker.published).toHaveLength(0);
	});

	describe("when holding publishes", () => {
		beforeEach(() => broker.holdPublishes());

		it("records a held publish once it is confirmed", async () => {
			const publishing = broker.publish(
				new Topic("a"),
				new Uint8Array([1]),
				eventId,
			);
			await broker.publishesHeld(1);

			broker.heldPublishes[0].confirm();
			await publishing;

			expect(broker.publishedTo("a")).toHaveLength(1);
		});

		it("rejects a held publish with the error it fails with, recording nothing", async () => {
			const seeded = new Error("broker down");
			const publishing = broker.publish(
				new Topic("a"),
				new Uint8Array([1]),
				eventId,
			);
			await broker.publishesHeld(1);

			broker.heldPublishes[0].fail(seeded);

			expect(await rejectionOf(publishing)).toBe(seeded);
			expect(broker.published).toHaveLength(0);
		});

		it("resolves a wait for held publishes already held", async () => {
			broker.publish(new Topic("a"), new Uint8Array([1]), eventId);
			broker.publish(new Topic("b"), new Uint8Array([2]), eventId);

			await broker.publishesHeld(2);

			expect(broker.heldPublishes.map((held) => held.topic.name)).toEqual([
				"a",
				"b",
			]);
		});
	});
});
