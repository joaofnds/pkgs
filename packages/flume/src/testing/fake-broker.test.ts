import { beforeEach, describe, expect, it } from "bun:test";
import {
	type DeliveredMessage,
	DeliveryMode,
	EventId,
	ParkingAddress,
	PublishRefusedError,
	PublishRejectedError,
	RetryPolicy,
	SettlementUnconfirmedError,
	Subscription,
	Topic,
} from "../index";
import { anError } from "../test-support/an-error";
import { rejectionOf } from "../test-support/rejection-of";
import { FakeBroker } from "./fake-broker";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
import { FakeClock } from "./fake-clock";
import { FakeRandom } from "./fake-random";
import { FakeServer } from "./fake-server";
import { RecordingHandler } from "./recording-handler";

const INSTANCE = "0000000000000001";

describe(FakeBroker, () => {
	const sub = new Subscription({
		topic: new Topic("user.created"),
		namespace: "billing",
		name: "send-email",
		handler: new RecordingHandler(),
		retry: new RetryPolicy({ maxAttempts: 1 }),
		delivery: DeliveryMode.Competing,
	});
	const eventId = new EventId({ producer: "billing", value: "order-42" });
	let clock: FakeClock;
	let broker: FakeBroker;
	let delivered: DeliveredMessage[];

	beforeEach(async () => {
		clock = new FakeClock();
		broker = new FakeServer().connect({
			id: INSTANCE,
			clock,
			random: new FakeRandom(),
		});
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
			namespace: "billing",
			name: "audit",
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery: DeliveryMode.Competing,
		});
		const running = await broker.consume(audit, async () => {});

		await running.stop();

		expect(broker.isConsuming(audit)).toBe(false);
	});

	it("refuses parking and settlement from a member that has stopped", async () => {
		const member = await broker.consume(sub, async () => {});
		const old = await broker.deliverFresh(sub, {
			id: "1",
			body: new Uint8Array(),
		});
		await member.stop();
		const fresh = await broker.redeliver(sub, {
			id: "1",
			body: new Uint8Array(),
			count: 2,
		});
		const parking = sub.parkingAddress();

		expect(await rejectionOf(old.park(parking, old.body))).toBeInstanceOf(
			SettlementUnconfirmedError,
		);
		expect(await rejectionOf(old.ack())).toBeInstanceOf(
			SettlementUnconfirmedError,
		);
		expect(broker.publishedTo(parking)).toHaveLength(0);
		const foreign = new ParkingAddress({
			topic: sub.topic,
			namespace: "billing",
			subscription: "another",
			delivery: DeliveryMode.Competing,
		});
		expect(await rejectionOf(fresh.park(foreign, fresh.body))).toEqual(
			anError(FakeBrokerMisuseError, { misuse: "foreign-parking-destination" }),
		);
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
		).toEqual(
			anError(FakeBrokerMisuseError, { misuse: "fresh-redelivery-count" }),
		);
	});

	it("refuses to deliver to a subscription with no consumer", async () => {
		const other = new Subscription({
			topic: new Topic("user.created"),
			namespace: "billing",
			name: "other",
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery: DeliveryMode.Competing,
		});

		expect(
			await rejectionOf(
				broker.deliverFresh(other, { id: "1", body: new Uint8Array() }),
			),
		).toEqual(
			anError(FakeBrokerMisuseError, { misuse: "unregistered-consumer" }),
		);
	});

	it("refuses to deliver to a stopped consumer", async () => {
		const audit = new Subscription({
			topic: new Topic("user.created"),
			namespace: "billing",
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
			anError(PublishRefusedError, {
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
			anError(PublishRejectedError, {
				cause: "not-declared",
				eventId,
			}),
		);
		expect(broker.published).toHaveLength(0);
	});

	describe("when routing what is published to a live topic", () => {
		const orders = new Topic("orders");

		function subscription(name: string) {
			return new Subscription({
				topic: orders,
				namespace: "billing",
				name,
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 1 }),
				delivery: DeliveryMode.Competing,
			});
		}

		async function member(
			to: Subscription,
			settle: (msg: DeliveredMessage) => Promise<void>,
		) {
			const seen: DeliveredMessage[] = [];
			const running = await broker.consume(to, async (msg) => {
				seen.push(msg);
				await settle(msg);
			});
			return { seen, running };
		}

		function publish(...bodies: number[]) {
			return Promise.all(
				bodies.map((body) =>
					broker.publish(orders, Uint8Array.of(body), eventId),
				),
			);
		}

		function attempts(seen: DeliveredMessage[]) {
			return seen.map((msg) => [msg.body[0], msg.deliveryCount]);
		}

		const ack = (msg: DeliveredMessage) => msg.ack();
		const hold = async () => {};

		it("delivers a published message to the topic's consumer as attempt 1", async () => {
			await broker.publish(sub.topic, Uint8Array.of(7), eventId);

			expect(
				delivered.map((msg) => [msg.topic.name, msg.body, msg.deliveryCount]),
			).toEqual([["user.created", Uint8Array.of(7), 1]]);
		});

		it("delivers every message to each subscription of the topic", async () => {
			const charge = await member(subscription("charge"), ack);
			const audit = await member(subscription("audit"), ack);

			await publish(1, 2);
			await broker.idle();

			expect(attempts(charge.seen)).toEqual([
				[1, 1],
				[2, 1],
			]);
			expect(attempts(audit.seen)).toEqual([
				[1, 1],
				[2, 1],
			]);
		});

		it("records each routed delivery in the order it was made", async () => {
			await member(subscription("charge"), ack);
			await member(subscription("audit"), ack);

			await publish(1);
			await broker.idle();

			expect(broker.deliveries.map((msg) => msg.body[0])).toEqual([1, 1]);
		});

		it("leaves undelivered what was published before the subscription's first consumer", async () => {
			await publish(1);

			const charge = await member(subscription("charge"), ack);
			await broker.idle();

			expect(charge.seen).toEqual([]);
		});

		it("keeps what is published while the subscription has no consumer for its next one", async () => {
			const first = await member(subscription("charge"), ack);
			await first.running.stop();
			await publish(1);

			const next = await member(subscription("charge"), ack);
			await broker.idle();

			expect(first.seen).toEqual([]);
			expect(attempts(next.seen)).toEqual([[1, 1]]);
		});

		it("passes over a member holding a delivery for an idle member", async () => {
			const holding = await member(subscription("charge"), hold);
			const idle = await member(subscription("charge"), ack);

			await publish(1, 2);
			await broker.idle();

			expect(attempts(holding.seen)).toEqual([[1, 1]]);
			expect(attempts(idle.seen)).toEqual([[2, 1]]);
		});

		it("redelivers a nacked message as the next attempt", async () => {
			const charge = await member(subscription("charge"), (msg) =>
				msg.deliveryCount === 1 ? msg.nack() : msg.ack(),
			);

			await publish(1);
			await broker.idle();

			expect(attempts(charge.seen)).toEqual([
				[1, 1],
				[1, 2],
			]);
		});

		it("redelivers a message whose delivery callback rejects as the next attempt once its lease ends", async () => {
			const charge = await member(subscription("charge"), async (msg) => {
				if (msg.deliveryCount === 1) throw new Error("handler crashed");

				await msg.ack();
			});
			await publish(1);
			await broker.idle();

			clock.advance(broker.server.leaseMs);
			await broker.idle();

			expect(attempts(charge.seen)).toEqual([
				[1, 1],
				[1, 2],
			]);
		});

		it("keeps a message whose delivery callback rejects until its lease ends", async () => {
			const charge = await member(subscription("charge"), async () => {
				throw new Error("handler crashed");
			});
			await publish(1);
			await broker.idle();

			clock.advance(broker.server.leaseMs - 1);
			await broker.idle();

			expect(attempts(charge.seen)).toEqual([[1, 1]]);
		});

		it("accepts settlement of a delivery whose callback rejected while its lease runs", async () => {
			const charge = await member(subscription("charge"), async () => {
				throw new Error("handler crashed");
			});
			await publish(1);
			await broker.idle();

			await charge.seen[0].ack();
			clock.advance(broker.server.leaseMs);
			await broker.idle();

			expect(attempts(charge.seen)).toEqual([[1, 1]]);
		});

		it("redelivers a delivery held past its lease as the next attempt", async () => {
			const charge = await member(subscription("charge"), hold);
			await publish(1);
			await broker.idle();

			clock.advance(broker.server.leaseMs);
			await broker.idle();

			expect(attempts(charge.seen)).toEqual([
				[1, 1],
				[1, 2],
			]);
		});

		it("keeps a held delivery with its holder until its lease ends", async () => {
			const charge = await member(subscription("charge"), hold);
			await publish(1);
			await broker.idle();

			clock.advance(broker.server.leaseMs - 1);
			await broker.idle();

			expect(attempts(charge.seen)).toEqual([[1, 1]]);
		});

		it("never redelivers an acknowledged delivery once its lease ends", async () => {
			const charge = await member(subscription("charge"), ack);
			await publish(1);
			await broker.idle();

			clock.advance(broker.server.leaseMs);
			await broker.idle();

			expect(attempts(charge.seen)).toEqual([[1, 1]]);
		});

		it("refuses settlement from a holder whose lease ended", async () => {
			const charge = await member(subscription("charge"), hold);
			await publish(1);
			await broker.idle();
			clock.advance(broker.server.leaseMs);
			await broker.idle();

			const late = await rejectionOf(charge.seen[0].ack());

			expect(late).toBeInstanceOf(SettlementUnconfirmedError);
		});

		it("hands a stopped member's unsettled delivery to another member as the next attempt", async () => {
			const holding = await member(subscription("charge"), hold);
			await publish(1);
			const surviving = await member(subscription("charge"), ack);

			await holding.running.stop();
			await broker.idle();

			expect(attempts(surviving.seen)).toEqual([[1, 2]]);
		});

		it("hands a stopped member's unsettled delivery on only once", async () => {
			const holding = await member(subscription("charge"), hold);
			await publish(1);
			const surviving = await member(subscription("charge"), ack);
			await holding.running.stop();
			await broker.idle();

			clock.advance(broker.server.leaseMs);
			await broker.idle();

			expect(attempts(surviving.seen)).toEqual([[1, 2]]);
		});

		it("refuses a second settlement of a routed delivery", async () => {
			const charge = await member(subscription("charge"), ack);
			await publish(1);
			await broker.idle();

			const again = rejectionOf(charge.seen[0].nack());

			expect(await again).toBeInstanceOf(SettlementUnconfirmedError);
			expect(attempts(charge.seen)).toEqual([[1, 1]]);
		});

		it("parks a routed delivery on its subscription's parking address", async () => {
			const charge = subscription("charge");
			await member(charge, async (msg) => {
				await msg.park(charge.parkingAddress(), msg.body);
				await msg.ack();
			});

			await publish(1);
			await broker.idle();

			expect(
				broker.publishedTo(charge.parkingAddress()).map((m) => m.body),
			).toEqual([Uint8Array.of(1)]);
		});

		it("resolves idle only once every delivery callback has finished", async () => {
			const gate = Promise.withResolvers<void>();
			let finished = false;
			await member(subscription("charge"), async (msg) => {
				await gate.promise;
				await msg.ack();
				finished = true;
			});
			await publish(1);

			const idle = broker.idle();
			gate.resolve();
			await idle;

			expect(finished).toBe(true);
		});
	});

	describe("when connected for an instance", () => {
		it("delivers a broadcast message with the instance id", async () => {
			const fanout = new Subscription({
				topic: new Topic("cache.invalidated"),
				namespace: "billing",
				name: "evict",
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 1 }),
				delivery: DeliveryMode.Broadcast,
			});
			const seen: DeliveredMessage[] = [];
			await broker.consume(fanout, async (msg) => {
				seen.push(msg);
			});

			await broker.deliverFresh(fanout, { id: "1", body: new Uint8Array() });

			expect(seen[0].instanceId).toBe(INSTANCE);
		});
	});

	describe("when two instances share a server", () => {
		const orders = new Topic("orders");
		let second: FakeBroker;

		beforeEach(() => {
			second = broker.server.connect({
				id: "0000000000000002",
				clock,
				random: new FakeRandom(),
			});
		});

		function subscription(delivery: DeliveryMode) {
			return new Subscription({
				topic: orders,
				namespace: "billing",
				name: "charge",
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 1 }),
				delivery,
			});
		}

		async function consumeOn(on: FakeBroker, to: Subscription) {
			const seen: DeliveredMessage[] = [];
			await on.consume(to, async (msg) => {
				seen.push(msg);
				await msg.ack();
			});
			return seen;
		}

		it("finds the broker it built for each instance", () => {
			expect(broker.server.broker("0000000000000002")).toBe(second);
		});

		it("refuses a second broker for an instance it already serves", () => {
			const again = () =>
				broker.server.connect({
					id: INSTANCE,
					clock,
					random: new FakeRandom(),
				});

			expect(again).toThrow(
				anError(FakeBrokerMisuseError, {
					misuse: "instance-connected",
					subject: INSTANCE,
				}),
			);
		});

		it("refuses to find a broker for an instance it never served", () => {
			const lookup = () => broker.server.broker("0000000000000003");

			expect(lookup).toThrow(
				anError(FakeBrokerMisuseError, {
					misuse: "instance-not-connected",
					subject: "0000000000000003",
				}),
			);
		});

		it("hands each message of a competing subscription to one instance", async () => {
			const competing = subscription(DeliveryMode.Competing);
			const atFirst = await consumeOn(broker, competing);
			const atSecond = await consumeOn(second, competing);

			await broker.publish(orders, Uint8Array.of(1), eventId);
			await second.publish(orders, Uint8Array.of(2), eventId);
			await Promise.all([broker.idle(), second.idle()]);

			expect(
				[...atFirst, ...atSecond].map((msg) => msg.body[0]).sort(),
			).toEqual([1, 2]);
		});

		it("delivers every message of a broadcast subscription to each instance under its id", async () => {
			const broadcast = subscription(DeliveryMode.Broadcast);
			const atFirst = await consumeOn(broker, broadcast);
			const atSecond = await consumeOn(second, broadcast);

			await broker.publish(orders, Uint8Array.of(1), eventId);
			await Promise.all([broker.idle(), second.idle()]);

			expect(
				[...atFirst, ...atSecond].map((msg) => [msg.body[0], msg.instanceId]),
			).toEqual([
				[1, INSTANCE],
				[1, "0000000000000002"],
			]);
		});

		it("starts a restarted broadcast consumer at new messages", async () => {
			const broadcast = subscription(DeliveryMode.Broadcast);
			const first = await broker.consume(broadcast, (msg) => msg.ack());
			await first.stop();
			await broker.publish(orders, Uint8Array.of(1), eventId);

			const restarted = await consumeOn(broker, broadcast);
			await broker.publish(orders, Uint8Array.of(2), eventId);
			await broker.idle();

			expect(restarted.map((msg) => msg.body[0])).toEqual([2]);
		});

		it("drops a stopped broadcast consumer's unsettled delivery", async () => {
			const broadcast = subscription(DeliveryMode.Broadcast);
			const first = await broker.consume(broadcast, async () => {});
			await broker.publish(orders, Uint8Array.of(1), eventId);
			await first.stop();

			const restarted = await consumeOn(broker, broadcast);
			clock.advance(broker.server.leaseMs);
			await broker.idle();

			expect(restarted).toEqual([]);
		});

		it("records what either instance publishes", async () => {
			await second.publish(orders, Uint8Array.of(1), eventId);

			expect(broker.publishedTo(orders).map((m) => m.body)).toEqual([
				Uint8Array.of(1),
			]);
		});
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
