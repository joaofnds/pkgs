import { beforeEach, describe, expect, it } from "bun:test";
import {
	type DeliveredMessage,
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "../index";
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
		const parking = sub.parkingTopic();

		await expect(old.park(parking, old.body)).rejects.toMatchObject({
			outcome: "refused",
		});
		await expect(old.ack()).rejects.toMatchObject({
			name: "SettlementUnconfirmedError",
		});
		expect(broker.publishedTo(parking)).toHaveLength(0);
		await expect(fresh.park(sub.topic, fresh.body)).rejects.toMatchObject({
			outcome: "refused",
		});
		expect(broker.publishedTo(sub.topic)).toHaveLength(0);
		await fresh.park(parking, fresh.body);
		await fresh.ack();

		expect(broker.publishedTo(parking)).toHaveLength(1);
		expect(old.acked).toBe(false);
		expect(fresh.acked).toBe(true);
	});

	it("refuses a redelivery with a fresh-delivery count", async () => {
		await expect(
			broker.redeliver(sub, { id: "1", body: new Uint8Array(), count: 1 }),
		).rejects.toMatchObject({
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

		await expect(
			broker.deliverFresh(other, { id: "1", body: new Uint8Array() }),
		).rejects.toMatchObject({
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

		await expect(
			broker.deliverFresh(audit, { id: "1", body: new Uint8Array() }),
		).rejects.toMatchObject({
			name: "FakeBrokerMisuseError",
			misuse: "stopped-consumer",
		});
	});

	it("fails delivered acks with the seeded error, leaving the message unacked", async () => {
		broker.failAcksWith(new Error("ack rejected"));

		const msg = await broker.deliverFresh(sub, {
			id: "1",
			body: new Uint8Array(),
		});

		await expect(msg.ack()).rejects.toThrow("ack rejected");
		expect(msg.acked).toBe(false);
	});

	it("records every published message", async () => {
		await broker.publish(new Topic("a"), new Uint8Array([1]));
		await broker.publish(new Topic("b"), new Uint8Array([2]));

		expect(broker.published).toHaveLength(2);
		expect(broker.publishedTo("b")).toHaveLength(1);
	});
});
