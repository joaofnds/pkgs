import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Declarer } from "../application/declarer";
import { DEFAULT_LEASE_MS, MIN_LEASE_MS } from "../domain/subscription";
import {
	BrokerClosedError,
	CloseIncompleteError,
	type DeliveredMessage,
	DeliveryMode,
	EventId,
	ParkingAddress,
	PublishRefusedError,
	PublishRejectedError,
	Retention,
	SettlementUnconfirmedError,
	Subscription,
	Topic,
	TopologyLostError,
} from "../index";
import { anError } from "../test-support/an-error";
import { billingSubscription } from "../test-support/billing-subscription";
import { nextTurn, settlesWithinATurn } from "../test-support/event-loop-turn";
import { ordersOwnedBy } from "../test-support/orders-owned-by";
import { ordersSubscription } from "../test-support/orders-subscription";
import { rejectionOf } from "../test-support/rejection-of";
import { consume } from "./consume";
import { FakeBroker } from "./fake-broker";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
import { FakeClock } from "./fake-clock";
import { FakeDeliveredMessage } from "./fake-delivered-message";
import { FakeRandom } from "./fake-random";
import { FakeServer } from "./fake-server";

const unbounded = new AbortController().signal;
const INSTANCE = "0000000000000001";
const SECOND_INSTANCE = "0000000000000002";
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
		broker = server.connect({
			id: INSTANCE,
			clock,
			random: new FakeRandom(),
		});
		await broker.connect(new AbortController().signal);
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

	describe("when routing what is published to a live topic", () => {
		let held: PromiseWithResolvers<void>;

		beforeEach(() => {
			held = Promise.withResolvers<void>();
		});

		afterEach(() => held.resolve());

		async function member(
			to: Subscription,
			settle: (msg: DeliveredMessage) => Promise<void>,
		) {
			const seen: DeliveredMessage[] = [];
			const running = await consume(broker, to, async (msg) => {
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

		it("keeps for a position what is published before its first consumer joins", async () => {
			const audit = ordersSubscription("audit");
			broker.server.createPosition(audit, "new");
			await publish(1);

			const late = await member(audit, ack);
			await broker.idle();

			expect(attempts(late.seen)).toEqual([[1, 1]]);
		});

		it("keeps what a redrive moves while the subscription's position is lost, and delivers it as attempt 1 once a create makes the position again", async () => {
			const audit = ordersSubscription("audit");
			broker.server.createPosition(audit, "new");
			broker.server.record(audit.parkingAddress(), Uint8Array.of(5));
			broker.server.deletePosition(audit);
			await broker.parking.redrive(
				audit,
				{ limit: 10 },
				{
					admit: () => {},
					choose: (entry) =>
						entry.kind === "frame"
							? { kind: "move", envelope: entry.frame }
							: { kind: "skip" },
				},
				new AbortController().signal,
			);

			broker.server.createPosition(audit, "new");
			const late = await member(audit, ack);
			await broker.idle();

			expect(attempts(late.seen)).toEqual([[5, 1]]);
		});

		it("delivers every message to each subscription of the topic", async () => {
			const charge = await member(ordersSubscription("charge"), ack);
			const audit = await member(ordersSubscription("audit"), ack);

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
			await member(ordersSubscription("charge"), ack);
			await member(ordersSubscription("audit"), ack);

			await publish(1);
			await broker.idle();

			expect(broker.deliveries.map((msg) => msg.body[0])).toEqual([1, 1]);
		});

		it("leaves undelivered what was published before the subscription's first consumer", async () => {
			await publish(1);

			const charge = await member(ordersSubscription("charge"), ack);
			await broker.idle();

			expect(charge.seen).toEqual([]);
		});

		it("keeps what is published while the subscription has no consumer for its next one", async () => {
			const first = await member(ordersSubscription("charge"), ack);
			await first.running.stop();
			await publish(1);

			const next = await member(ordersSubscription("charge"), ack);
			await broker.idle();

			expect(first.seen).toEqual([]);
			expect(attempts(next.seen)).toEqual([[1, 1]]);
		});

		it("passes over a member holding a delivery for an idle member", async () => {
			const holding = await member(ordersSubscription("charge"), hold);
			const idle = await member(ordersSubscription("charge"), ack);

			await publish(1, 2);
			await broker.idle();

			expect(attempts(holding.seen)).toEqual([[1, 1]]);
			expect(attempts(idle.seen)).toEqual([[2, 1]]);
		});

		it("holds a message back until a running callback frees one of its member's slots", async () => {
			const callback = Promise.withResolvers<void>();
			const busy = await member(
				ordersSubscription("charge", { slots: 1 }),
				() => callback.promise,
			);
			await publish(1, 2);
			await nextTurn();
			const whileRunning = attempts(busy.seen);

			callback.resolve();
			await broker.idle();

			expect(whileRunning).toEqual([[1, 1]]);
			expect(attempts(busy.seen)).toEqual([
				[1, 1],
				[2, 1],
			]);
		});

		it("bounds each member by its own subscription's slots", async () => {
			const one = await member(
				ordersSubscription("charge", { slots: 1 }),
				() => held.promise,
			);
			await publish(1, 2, 3, 4);
			await nextTurn();

			const three = await member(
				ordersSubscription("charge", { slots: 3 }),
				() => held.promise,
			);
			await nextTurn();

			expect(attempts(one.seen)).toEqual([[1, 1]]);
			expect(attempts(three.seen)).toEqual([
				[2, 1],
				[3, 1],
				[4, 1],
			]);
		});

		it("redelivers past its lease to another member a delivery whose callback still fills its holder's slots", async () => {
			const busy = await member(
				ordersSubscription("charge", { slots: 1 }),
				() => held.promise,
			);
			await publish(1);
			await nextTurn();
			const other = await member(
				ordersSubscription("charge", { slots: 1 }),
				ack,
			);

			clock.advance(DEFAULT_LEASE_MS);
			await nextTurn();

			expect(attempts(busy.seen)).toEqual([[1, 1]]);
			expect(attempts(other.seen)).toEqual([[1, 2]]);
		});

		it("redelivers a nacked message as the next attempt", async () => {
			const charge = await member(ordersSubscription("charge"), async (msg) => {
				if (msg.deliveryCount === 1) await msg.nack();
				else await msg.ack();
			});

			await publish(1);
			await broker.idle();

			expect(attempts(charge.seen)).toEqual([
				[1, 1],
				[1, 2],
			]);
		});

		describe("when every subscription settles what a topic holds", () => {
			const charge = ordersSubscription("charge");
			const audit = ordersSubscription("audit");

			function topicRetaining(retention: Retention): void {
				broker.server.createTopic(orders, retention);
			}

			async function lengthAfter(
				settleAudit: (msg: DeliveredMessage) => Promise<void>,
			): Promise<number> {
				await member(charge, ack);
				await member(audit, settleAudit);
				await publish(1);
				await broker.idle();

				return broker.server.topicLength(orders);
			}

			it("removes the message from an untilAcknowledged topic", async () => {
				topicRetaining(Retention.untilAcknowledged({ maxAgeMs: 60_000 }));

				expect(await lengthAfter(ack)).toBe(0);
			});

			it("keeps the message on an untilAcknowledged topic while one subscription holds it", async () => {
				topicRetaining(Retention.untilAcknowledged({ maxAgeMs: 60_000 }));

				expect(await lengthAfter(hold)).toBe(1);
			});

			it("keeps the message on a window topic", async () => {
				topicRetaining(Retention.window({ maxAgeMs: 60_000 }));

				expect(await lengthAfter(ack)).toBe(1);
			});
		});

		describe("when a sweep removes a message a member holds", () => {
			it("redelivers it no more once the member hands it back", async () => {
				const charge = await member(
					ordersSubscription("charge"),
					async (msg) => {
						await held.promise;
						if (msg.deliveryCount === 1) await msg.nack();
						else await msg.ack();
					},
				);
				await publish(1);

				await broker.retention.sweep({
					topic: orders,
					strategy: "window",
					cutoffMs: clock.now().getTime() + 1,
					periodMs: 60_000,
					signal: new AbortController().signal,
					counted: () => {},
					parkings: [],
					expired: () => {},
				});
				held.resolve();
				await broker.idle();

				expect(attempts(charge.seen)).toEqual([[1, 1]]);
			});
		});

		describe("when a message is nacked with a retry delay", () => {
			const RETRY_DELAY_MS = 1_000;

			async function nackedOnce() {
				const charge = await member(
					ordersSubscription("charge"),
					async (msg) => {
						if (msg.deliveryCount === 1) await msg.nack(RETRY_DELAY_MS);
						else await msg.ack();
					},
				);

				await publish(1);
				await broker.idle();

				return charge;
			}

			it("keeps the message back until its delay passes", async () => {
				const charge = await nackedOnce();

				clock.advance(RETRY_DELAY_MS - 1);
				await broker.idle();

				expect(attempts(charge.seen)).toEqual([[1, 1]]);
			});

			it("redelivers it no more once a fenced holder acknowledges it before its delay passes", async () => {
				const charge = await member(
					ordersSubscription("charge"),
					async (msg) => {
						if (msg.deliveryCount === 2) await msg.nack(RETRY_DELAY_MS);
					},
				);
				await publish(1);
				await broker.idle();
				clock.advance(DEFAULT_LEASE_MS);
				await broker.idle();

				await charge.seen[0].ack();
				clock.advance(RETRY_DELAY_MS);
				await broker.idle();

				expect(attempts(charge.seen)).toEqual([
					[1, 1],
					[1, 2],
				]);
			});

			it("redelivers the message as the next attempt once its delay passes", async () => {
				const charge = await nackedOnce();

				clock.advance(RETRY_DELAY_MS);
				await broker.idle();

				expect(attempts(charge.seen)).toEqual([
					[1, 1],
					[1, 2],
				]);
			});
		});

		it("redelivers a message whose delivery callback rejects as the next attempt once its lease ends", async () => {
			const charge = await member(ordersSubscription("charge"), async (msg) => {
				if (msg.deliveryCount === 1) throw new Error("handler crashed");

				await msg.ack();
			});
			await publish(1);
			await broker.idle();

			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect(attempts(charge.seen)).toEqual([
				[1, 1],
				[1, 2],
			]);
		});

		it("keeps a message whose delivery callback rejects until its lease ends", async () => {
			const charge = await member(ordersSubscription("charge"), async () => {
				throw new Error("handler crashed");
			});
			await publish(1);
			await broker.idle();

			clock.advance(DEFAULT_LEASE_MS - 1);
			await broker.idle();

			expect(attempts(charge.seen)).toEqual([[1, 1]]);
		});

		it("keeps an extended delivery a full lease past its extension", async () => {
			const charge = await member(ordersSubscription("charge"), async () => {
				throw new Error("handler crashed");
			});
			await publish(1);
			await broker.idle();
			clock.advance(DEFAULT_LEASE_MS - 1);

			await charge.seen[0].extend();
			clock.advance(DEFAULT_LEASE_MS - 1);
			await broker.idle();
			const held = attempts(charge.seen);
			clock.advance(1);
			await broker.idle();

			expect(held).toEqual([[1, 1]]);
			expect(attempts(charge.seen)).toEqual([
				[1, 1],
				[1, 2],
			]);
		});

		it("delivers an acknowledged delivery no more once it is extended", async () => {
			const charge = await member(ordersSubscription("charge"), ack);
			await publish(1);
			await broker.idle();

			await charge.seen[0].extend();
			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect(attempts(charge.seen)).toEqual([[1, 1]]);
		});

		it("accepts settlement of a delivery whose callback rejected while its lease runs", async () => {
			const charge = await member(ordersSubscription("charge"), async () => {
				throw new Error("handler crashed");
			});
			await publish(1);
			await broker.idle();

			await charge.seen[0].ack();
			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect(attempts(charge.seen)).toEqual([[1, 1]]);
		});

		it("redelivers a delivery held past its lease as the next attempt", async () => {
			const charge = await member(ordersSubscription("charge"), hold);
			await publish(1);
			await broker.idle();

			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect(attempts(charge.seen)).toEqual([
				[1, 1],
				[1, 2],
			]);
		});

		describe("when a reconcile changed the subscription's lease", () => {
			it("redelivers a delivery held past the new lease", async () => {
				const charge = await member(ordersSubscription("charge"), hold);
				await broker.topology.reconcilePosition(
					ordersSubscription("charge", { leaseMs: MIN_LEASE_MS }),
				);
				await publish(1);
				await broker.idle();

				clock.advance(MIN_LEASE_MS);
				await broker.idle();

				expect(attempts(charge.seen)).toEqual([
					[1, 1],
					[1, 2],
				]);
			});
		});

		describe("when the next delivery is lost in transit", () => {
			it("hands the delivery to no member", async () => {
				const charge = await member(ordersSubscription("charge"), ack);
				broker.loseNextDelivery();
				await publish(1);
				await broker.idle();

				expect(attempts(charge.seen)).toEqual([]);
			});

			it("keeps the member's slot free for the next delivery", async () => {
				const charge = await member(
					ordersSubscription("charge", { slots: 1 }),
					hold,
				);
				broker.loseNextDelivery();
				await publish(1, 2);
				await broker.idle();

				expect(attempts(charge.seen)).toEqual([[2, 1]]);
			});

			it("delivers it as the next attempt once its lease ends", async () => {
				const charge = await member(ordersSubscription("charge"), ack);
				broker.loseNextDelivery();
				await publish(1);
				await broker.idle();

				clock.advance(DEFAULT_LEASE_MS);
				await broker.idle();

				expect(attempts(charge.seen)).toEqual([[1, 2]]);
			});
		});

		it("keeps a held delivery with its holder until its lease ends", async () => {
			const charge = await member(ordersSubscription("charge"), hold);
			await publish(1);
			await broker.idle();

			clock.advance(DEFAULT_LEASE_MS - 1);
			await broker.idle();

			expect(attempts(charge.seen)).toEqual([[1, 1]]);
		});

		it("never redelivers an acknowledged delivery once its lease ends", async () => {
			const charge = await member(ordersSubscription("charge"), ack);
			await publish(1);
			await broker.idle();

			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect(attempts(charge.seen)).toEqual([[1, 1]]);
		});

		it("never redelivers a parked delivery once its lease ends", async () => {
			const charge = await member(ordersSubscription("charge"), async (msg) => {
				await msg.park(
					ordersSubscription("charge").parkingAddress(),
					msg.body,
					unbounded,
				);
			});
			await publish(1);
			await broker.idle();

			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect(attempts(charge.seen)).toEqual([[1, 1]]);
		});

		it("redelivers a delivery whose parking write the server refused once its lease ends", async () => {
			const charge = ordersSubscription("charge");
			const refused = new Error("parking refused");
			const allow = server.refuseParkingWith(charge, refused);
			const parks: unknown[] = [];
			const charging = await member(charge, async (msg) => {
				parks.push(
					await msg
						.park(charge.parkingAddress(), msg.body, unbounded)
						.catch((e) => e),
				);
			});
			await publish(1);
			await broker.idle();

			allow();
			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect([
				attempts(charging.seen),
				parks,
				broker.publishedTo(charge.parkingAddress()).length,
			]).toEqual([
				[
					[1, 1],
					[1, 2],
				],
				[refused, "held"],
				1,
			]);
		});

		it("redelivers a delivery whose park the server stored without acknowledging, and holds it parked once however often it parks again", async () => {
			const charge = ordersSubscription("charge");
			const refused = new Error("acknowledgement refused");
			broker.failParkAcknowledgementsWith(refused);
			const parks: unknown[] = [];
			const charging = await member(charge, async (msg) => {
				parks.push(
					await msg
						.park(charge.parkingAddress(), msg.body, unbounded)
						.catch((e) => e),
				);
			});
			await publish(1);
			await broker.idle();

			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect([
				attempts(charging.seen),
				parks,
				broker.publishedTo(charge.parkingAddress()).length,
			]).toEqual([
				[
					[1, 1],
					[1, 2],
				],
				[refused, refused],
				1,
			]);
		});

		it("keeps a delivery pending whose park's acknowledgement is lost, and fails the park only once its signal aborts", async () => {
			const charge = ordersSubscription("charge");
			broker.loseParkAcknowledgements();
			const settling = new AbortController();
			const charging = await member(charge, async () => {});
			await publish(1);
			await broker.idle();
			const [msg] = charging.seen;

			const park = rejectionOf(
				msg.park(charge.parkingAddress(), msg.body, settling.signal),
			);
			const settledBefore = await settlesWithinATurn(park);
			settling.abort();

			expect({
				settledBefore,
				rejection: await park,
				parked: broker.publishedTo(charge.parkingAddress()).length,
				pending: broker.server.pendingDeliveries(charge),
			}).toEqual({
				settledBefore: false,
				rejection: expect.any(SettlementUnconfirmedError),
				parked: 1,
				pending: 1,
			});
		});

		describe("when the subscription's parking was deleted", () => {
			it("fails a park with TopologyLostError, ends its consumer as lost and redelivers the delivery once its lease ends", async () => {
				const charge = ordersSubscription("charge");
				const parks: unknown[] = [];
				const parking = await consume(broker, charge, async (msg) => {
					parks.push(
						await msg
							.park(charge.parkingAddress(), msg.body, unbounded)
							.catch((e) => e),
					);
				});
				server.deleteParking(charge);
				await publish(1);
				await broker.idle();
				const later = await member(charge, hold);

				clock.advance(DEFAULT_LEASE_MS);
				await broker.idle();

				expect([parks, parking.lifetime.state, attempts(later.seen)]).toEqual([
					[expect.any(TopologyLostError)],
					{
						status: "terminal",
						reason: "lost",
						cause: expect.any(TopologyLostError),
					},
					[[1, 2]],
				]);
			});

			it("reads the position as absent until a create makes the parking again, without what it held", async () => {
				const charge = ordersSubscription("charge");
				server.createPosition(charge, "new");
				await member(charge, async (msg) => {
					await msg.park(charge.parkingAddress(), msg.body, unbounded);
				});
				await publish(1);
				await broker.idle();
				server.deleteParking(charge);
				const absent = server.inspectPosition(charge);

				server.createPosition(charge, "new");

				expect([
					absent,
					server.inspectPosition(charge).kind,
					await broker.parking.list(
						charge,
						{ limit: 100 },
						new AbortController().signal,
					),
				]).toEqual([{ kind: "absent", lost: ["parking"] }, "present", []]);
			});
		});

		describe("when flume deletes a position", () => {
			it("deletes the subscription's parked messages", async () => {
				const charge = ordersSubscription("charge");
				await member(charge, async (msg) => {
					await msg.park(charge.parkingAddress(), msg.body, unbounded);
				});
				await publish(1);
				await broker.idle();

				await broker.topology.deletePosition(charge);

				expect(
					await broker.parking.list(
						charge,
						{ limit: 100 },
						new AbortController().signal,
					),
				).toEqual([]);
			});
		});

		async function expiredDelivery(): Promise<DeliveredMessage> {
			const charge = await member(ordersSubscription("charge"), hold);

			await publish(1);
			await broker.idle();
			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			return charge.seen[0];
		}

		const settlements = [
			["extend", (msg: DeliveredMessage) => msg.extend()],
			["nack", (msg: DeliveredMessage) => msg.nack()],
			[
				"park",
				(msg: DeliveredMessage) =>
					msg.park(
						ordersSubscription("charge").parkingAddress(),
						new Uint8Array(),
						unbounded,
					),
			],
		] as const;

		it.each(settlements)(
			"finds a %s fenced once the delivery's lease ended",
			async (_, settle) => {
				const expired = await expiredDelivery();

				const late = await settle(expired);

				expect(late).toBe("fenced");
			},
		);

		it("records nothing a holder asks after its lease ended", async () => {
			const expired = await expiredDelivery();

			await expired.extend();
			await expired.nack();
			await expired.park(
				ordersSubscription("charge").parkingAddress(),
				new Uint8Array(),
				unbounded,
			);

			expect(expired).toMatchObject({
				extensions: 0,
				nacked: false,
				parked: undefined,
			});
		});

		describe("when a holder settles while its broker is disconnected", () => {
			const asked = [["ack", ack], ...settlements] as const;
			let charge: Awaited<ReturnType<typeof member>>;

			beforeEach(async () => {
				charge = await member(ordersSubscription("charge"), hold);
				await publish(1);
				await broker.idle();
				clock.advance(DEFAULT_LEASE_MS - 1);
				broker.dropConnection();
			});

			it.each(asked)(
				"fails the %s as unconfirmed and records no settlement",
				async (_, settle) => {
					const [delivery] = charge.seen;

					const failure = await rejectionOf(settle(delivery));

					expect(failure).toEqual(anError(SettlementUnconfirmedError));
					expect(delivery).toMatchObject({
						acked: false,
						nacked: false,
						parked: undefined,
					});
				},
			);

			it.each(asked)(
				"fails the %s as unconfirmed, though the delivery's lease ended since",
				async (_, settle) => {
					clock.advance(1);

					const failure = await rejectionOf(settle(charge.seen[0]));

					expect(failure).toEqual(anError(SettlementUnconfirmedError));
				},
			);

			it.each(asked)(
				"leaves the delivery the lease it had after a failed %s",
				async (_, settle) => {
					await Promise.allSettled([settle(charge.seen[0])]);
					broker.restoreConnection();
					await broker.idle();
					const held = attempts(charge.seen);

					clock.advance(1);
					await broker.idle();

					expect({ held, after: attempts(charge.seen) }).toEqual({
						held: [[1, 1]],
						after: [
							[1, 1],
							[1, 2],
						],
					});
				},
			);
		});

		it("fails an extend whose connection drops before the reply as unconfirmed", async () => {
			await member(ordersSubscription("charge"), hold);
			await publish(1);
			await broker.idle();
			const [delivery] = broker.deliveries;
			const reply = delivery.holdExtensionReplies();
			const extending = rejectionOf(delivery.extend());

			broker.dropConnection();
			reply();

			expect(await extending).toEqual(anError(SettlementUnconfirmedError));
		});

		it("stores no dead letter for a park whose connection drops before the write", async () => {
			const charge = ordersSubscription("charge");
			const write = broker.holdParks();
			const holding = await member(charge, hold);
			await publish(1);
			await broker.idle();
			const parking = rejectionOf(
				holding.seen[0].park(
					charge.parkingAddress(),
					new Uint8Array(),
					unbounded,
				),
			);

			broker.dropConnection();
			write();

			expect(await parking).toEqual(anError(SettlementUnconfirmedError));
			expect(broker.publishedTo(charge.parkingAddress())).toEqual([]);
		});

		it("settles the message for every holder when a fenced holder acknowledges it", async () => {
			const charge = await member(ordersSubscription("charge"), hold);
			await publish(1);
			await broker.idle();
			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			await charge.seen[0].ack();
			const current = await charge.seen[1].nack();
			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect(current).toBe("fenced");
			expect(attempts(charge.seen)).toEqual([
				[1, 1],
				[1, 2],
			]);
		});

		it("ends a member's stop only once the deliveries it holds return", async () => {
			const holding = await member(
				ordersSubscription("charge"),
				() => held.promise,
			);
			await publish(1);

			const stopping = holding.running.stop();

			expect(await settlesWithinATurn(stopping)).toBe(false);
		});

		it("hands a stopping member nothing more", async () => {
			const holding = await member(
				ordersSubscription("charge"),
				() => held.promise,
			);
			await publish(1);
			void holding.running.stop();

			await publish(2);
			await nextTurn();

			expect(attempts(holding.seen)).toEqual([[1, 1]]);
		});

		it("hands a stopped member's unsettled delivery to another member once its lease ends", async () => {
			const holding = await member(ordersSubscription("charge"), hold);
			await publish(1);
			const surviving = await member(ordersSubscription("charge"), ack);
			await holding.running.stop();

			clock.advance(DEFAULT_LEASE_MS - 1);
			await broker.idle();
			const leased = attempts(surviving.seen);
			clock.advance(1);
			await broker.idle();

			expect({ leased, returned: attempts(surviving.seen) }).toEqual({
				leased: [],
				returned: [[1, 2]],
			});
		});

		it("delivers no more a message its stopped holder acknowledged before another member joined", async () => {
			const holding = await member(ordersSubscription("charge"), hold);
			await publish(1);
			await holding.running.stop();

			await holding.seen[0].ack();
			const joining = await member(ordersSubscription("charge"), ack);
			await broker.idle();

			expect(attempts(joining.seen)).toEqual([]);
		});

		it("finds an acknowledged delivery fenced", async () => {
			const charge = await member(ordersSubscription("charge"), ack);
			await publish(1);
			await broker.idle();

			const again = await charge.seen[0].nack();

			expect(again).toBe("fenced");
			expect(attempts(charge.seen)).toEqual([[1, 1]]);
		});

		it("parks a routed delivery on its subscription's parking address", async () => {
			const charge = ordersSubscription("charge");
			await member(charge, async (msg) => {
				await msg.park(charge.parkingAddress(), msg.body, unbounded);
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
			await member(ordersSubscription("charge"), async (msg) => {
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
			const fanout = ordersSubscription("evict", {
				delivery: DeliveryMode.Broadcast,
			});
			const seen: DeliveredMessage[] = [];
			await consume(broker, fanout, async (msg) => {
				seen.push(msg);
			});

			await broker.deliverFresh(fanout, { id: "1", body: new Uint8Array() });

			expect(seen[0].instanceId).toBe(INSTANCE);
		});
	});

	describe("when holding closes", () => {
		let held: FakeBroker;

		beforeEach(async () => {
			held = new FakeServer().connect({
				id: INSTANCE,
				clock,
				random: new FakeRandom(),
			});
			await held.connect(new AbortController().signal);
			held.holdCloses();
		});

		it("rejects naming the fake connection once its signal aborts", async () => {
			const deadline = new AbortController();
			const reason = new Error("stop deadline");
			const closing = rejectionOf(held.close(deadline.signal));

			deadline.abort(reason);

			expect(await closing).toEqual(
				anError(CloseIncompleteError, {
					outstanding: ["fake connection"],
					cause: reason,
				}),
			);
		});

		describe("while a close is held", () => {
			let release: AbortController;
			let closing: Promise<unknown>;

			beforeEach(() => {
				release = new AbortController();
				closing = rejectionOf(held.close(release.signal));
			});

			afterEach(async () => {
				release.abort();
				await closing;
			});

			it("reads disconnected", () => {
				expect(held.connected).toBe(false);
			});

			it("holds a second close open with the first", async () => {
				const second = held.close(new AbortController().signal);

				expect(await settlesWithinATurn(second)).toBe(false);
			});

			it("ends a second close once the first gives up", async () => {
				const second = held.close(new AbortController().signal);

				release.abort();

				expect(await settlesWithinATurn(second)).toBe(true);
			});
		});

		it("closes at once a broker whose close it already ended", async () => {
			const deadline = new AbortController();
			const first = rejectionOf(held.close(deadline.signal));
			deadline.abort();
			await first;

			await held.close(new AbortController().signal);
		});
	});

	it("refuses a close while a consumer it was never asked to stop runs", async () => {
		expect(
			await rejectionOf(broker.close(new AbortController().signal)),
		).toEqual(
			anError(FakeBrokerMisuseError, {
				misuse: "closed-with-running-consumers",
			}),
		);
	});

	describe("when holding consumer stops", () => {
		let held: FakeBroker;
		let stopping: Promise<unknown>;

		beforeEach(async () => {
			held = new FakeServer().connect({
				id: INSTANCE,
				clock,
				random: new FakeRandom(),
			});
			await held.connect(new AbortController().signal);
			const consumer = await consume(held, sub, async () => {});

			held.holdConsumerStops();
			stopping = rejectionOf(consumer.stop());
		});

		afterEach(async () => {
			await held.close(new AbortController().signal);
			await stopping;
		});

		it("keeps a consumer's stop pending", async () => {
			expect(await settlesWithinATurn(stopping)).toBe(false);
		});

		it("rejects a held consumer stop once it closes", async () => {
			await held.close(new AbortController().signal);

			expect(await stopping).toEqual(anError(BrokerClosedError));
		});
	});

	describe("when holding the consumer preparations a predicate selects", () => {
		const terms = { leaseMs: DEFAULT_LEASE_MS, removesAcknowledged: false };
		let held: FakeBroker;

		beforeEach(async () => {
			held = new FakeServer().connect({
				id: INSTANCE,
				clock,
				random: new FakeRandom(),
			});
			await held.connect(new AbortController().signal);
			held.holdPrepares((prepared) => prepared.name === sub.name);
		});

		afterEach(() => held.close(new AbortController().signal));

		it("keeps a selected preparation pending", async () => {
			const preparing = rejectionOf(held.prepare(sub, terms, async () => {}));

			expect(await settlesWithinATurn(preparing)).toBe(false);
		});

		it("prepares a consumer the predicate leaves out", async () => {
			const preparing = held.prepare(
				ordersSubscription("audit"),
				terms,
				async () => {},
			);

			expect(await settlesWithinATurn(preparing)).toBe(true);
			expect(await preparing).toBeDefined();
		});
	});

	describe("when a broadcast consumer stops after the broker closed", () => {
		const broadcast = ordersSubscription("refresh-cache", {
			delivery: DeliveryMode.Broadcast,
		});
		let closed: FakeServer;
		let stopping: Promise<unknown>;

		beforeEach(async () => {
			closed = new FakeServer();
			const closing = closed.connect({
				id: INSTANCE,
				clock,
				random: new FakeRandom(),
			});

			await closing.connect(new AbortController().signal);
			const consumer = await closing.prepare(
				broadcast,
				{ leaseMs: broadcast.leaseMs, removesAcknowledged: false },
				async () => {},
			);

			await closing.close(new AbortController().signal);

			stopping = rejectionOf(consumer.stop());
		});

		it("rejects the stop", async () => {
			expect(await stopping).toEqual(anError(BrokerClosedError));
		});

		it("leaves the position on the server", async () => {
			await stopping;

			expect(closed.instancePositions(broadcast.topic, 0)).toHaveLength(1);
		});
	});

	describe("when holding connects", () => {
		let held: FakeBroker;

		beforeEach(() => {
			held = new FakeServer().connect({
				id: INSTANCE,
				clock,
				random: new FakeRandom(),
			});
			held.holdConnects();
		});

		it("rejects a connect with its signal's reason once the signal aborts", async () => {
			const dial = new AbortController();
			const reason = new Error("gave up");
			const connecting = rejectionOf(held.connect(dial.signal));

			dial.abort(reason);

			expect([await connecting, held.connected]).toEqual([reason, false]);
		});

		it("keeps the dial open until it closes", async () => {
			const dial = new AbortController();
			const connecting = rejectionOf(held.connect(dial.signal));
			dial.abort();
			await connecting;

			const dialling = held.dialling;
			await held.close(new AbortController().signal);

			expect([dialling, held.dialling]).toEqual([true, false]);
		});

		it("rejects a connect a close overtook", async () => {
			const connecting = rejectionOf(
				held.connect(new AbortController().signal),
			);

			await held.close(new AbortController().signal);

			expect([await connecting, held.connected]).toEqual([
				anError(BrokerClosedError),
				false,
			]);
		});
	});

	describe("when holding topology replies", () => {
		let held: FakeBroker;

		beforeEach(async () => {
			held = new FakeServer().connect({
				id: INSTANCE,
				clock,
				random: new FakeRandom(),
			});
			await held.connect(new AbortController().signal);
			held.holdTopology();
		});

		afterEach(() => held.close(new AbortController().signal));

		it("keeps a topology call pending", async () => {
			const reading = rejectionOf(held.topology.serverTime());

			expect(await settlesWithinATurn(reading)).toBe(false);
		});

		it("rejects a held topology call once it closes", async () => {
			const reading = rejectionOf(held.topology.serverTime());

			await held.close(new AbortController().signal);

			expect(await reading).toEqual(anError(BrokerClosedError));
		});
	});

	describe("when two instances share a server", () => {
		let second: FakeBroker;

		beforeEach(async () => {
			second = broker.server.connect({
				id: SECOND_INSTANCE,
				clock,
				random: new FakeRandom(),
			});
			await second.connect(new AbortController().signal);
		});

		async function consumeOn(on: FakeBroker, to: Subscription) {
			const seen: DeliveredMessage[] = [];

			await consume(on, to, async (msg) => {
				seen.push(msg);
				await msg.ack();
			});

			return seen;
		}

		it("keeps the topic entry the first instance declared", async () => {
			await new Declarer(broker.topology).declare(
				ordersOwnedBy("billing", 60_000),
			);
			clock.advance(1_000);

			await new Declarer(second.topology).declare(
				ordersOwnedBy("shipping", 120_000),
			);

			expect(broker.server.topicEntry("orders")).toEqual({
				version: 1,
				owner: "billing",
				declaredAt: 0,
				state: "active",
				settings: {
					strategy: "untilAcknowledged",
					maxAgeMs: 60_000,
					deduplicationWindowMs: 60_000,
				},
			});
		});

		it("finds the broker it built for each instance", () => {
			expect(broker.server.broker(SECOND_INSTANCE)).toBe(second);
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
			const competing = ordersSubscription("charge", {
				delivery: DeliveryMode.Competing,
			});
			const atFirst = await consumeOn(broker, competing);
			const atSecond = await consumeOn(second, competing);

			await broker.publish(orders, Uint8Array.of(1), eventId);
			await second.publish(orders, Uint8Array.of(2), eventId);
			await Promise.all([broker.idle(), second.idle()]);

			expect(
				[...atFirst, ...atSecond].map((msg) => msg.body[0]).sort(),
			).toEqual([1, 2]);
		});

		describe("when an instance's connection is dropped", () => {
			it("hands the messages of a competing subscription to the instance still connected", async () => {
				const charge = ordersSubscription("charge");
				const atFirst = await consumeOn(broker, charge);
				const atSecond = await consumeOn(second, charge);
				broker.dropConnection();

				await second.publish(orders, Uint8Array.of(1), eventId);
				await second.publish(orders, Uint8Array.of(2), eventId);
				await Promise.all([broker.idle(), second.idle()]);

				expect(atFirst).toEqual([]);
				expect(atSecond.map((msg) => msg.body[0])).toEqual([1, 2]);
			});

			it("keeps a broadcast message for the instance until its connection is restored", async () => {
				const atFirst = await consumeOn(
					broker,
					ordersSubscription("charge", { delivery: DeliveryMode.Broadcast }),
				);
				broker.dropConnection();
				await second.publish(orders, Uint8Array.of(1), eventId);
				await broker.idle();
				const whileDropped = atFirst.length;

				broker.restoreConnection();
				await broker.idle();

				expect(whileDropped).toBe(0);
				expect(atFirst.map((msg) => [msg.body[0], msg.deliveryCount])).toEqual([
					[1, 1],
				]);
			});

			it("keeps the broadcast position of a consumer stopped since, and fails the stop", async () => {
				const cache = ordersSubscription("cache", {
					delivery: DeliveryMode.Broadcast,
				});
				const consumer = await consume(broker, cache, async () => {});
				broker.dropConnection();

				const rejection = await rejectionOf(consumer.stop());

				expect([
					rejection,
					second.server.instancePositions(orders, 0),
				]).toMatchObject([
					new Error("the connection is down, so the position remains"),
					[{ subscription: { name: "cache" } }],
				]);
			});

			it("hands a consumer started since nothing until the connection is restored", async () => {
				broker.dropConnection();
				const atFirst = await consumeOn(broker, ordersSubscription("charge"));
				await second.publish(orders, Uint8Array.of(1), eventId);
				await broker.idle();
				const whileDropped = atFirst.length;

				broker.restoreConnection();
				await broker.idle();

				expect(whileDropped).toBe(0);
				expect(atFirst.map((msg) => msg.body[0])).toEqual([1]);
			});

			it("ends its consumer of a deleted position as lost only once the connection is restored", async () => {
				const charge = ordersSubscription("charge");
				const { lifetime } = await consume(broker, charge, async () => {});
				broker.dropConnection();
				second.server.deletePosition(charge);
				const whileDropped = lifetime.state;

				broker.restoreConnection();

				expect([whileDropped, lifetime.state]).toEqual([
					{ status: "running" },
					{
						status: "terminal",
						reason: "lost",
						cause: expect.any(TopologyLostError),
					},
				]);
			});
		});

		it("delivers every message of a broadcast subscription to each instance under its id", async () => {
			const broadcast = ordersSubscription("charge", {
				delivery: DeliveryMode.Broadcast,
			});
			const atFirst = await consumeOn(broker, broadcast);
			const atSecond = await consumeOn(second, broadcast);

			await broker.publish(orders, Uint8Array.of(1), eventId);
			await Promise.all([broker.idle(), second.idle()]);

			expect(
				[...atFirst, ...atSecond].map((msg) => [msg.body[0], msg.instanceId]),
			).toEqual([
				[1, INSTANCE],
				[1, SECOND_INSTANCE],
			]);
		});

		it("starts a restarted broadcast consumer at new messages", async () => {
			const broadcast = ordersSubscription("charge", {
				delivery: DeliveryMode.Broadcast,
			});
			const first = await consume(broker, broadcast, (msg) => msg.ack());
			await first.stop();
			await broker.publish(orders, Uint8Array.of(1), eventId);

			const restarted = await consumeOn(broker, broadcast);
			await broker.publish(orders, Uint8Array.of(2), eventId);
			await broker.idle();

			expect(restarted.map((msg) => msg.body[0])).toEqual([2]);
		});

		it("drops a stopped broadcast consumer's unsettled delivery", async () => {
			const broadcast = ordersSubscription("charge", {
				delivery: DeliveryMode.Broadcast,
			});
			const first = await consume(broker, broadcast, async () => {});
			await broker.publish(orders, Uint8Array.of(1), eventId);
			await first.stop();

			const restarted = await consumeOn(broker, broadcast);
			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect(restarted).toEqual([]);
		});

		describe("when counting the deliveries the server holds pending", () => {
			const competing = ordersSubscription("charge", { slots: 1 });
			const broadcast = ordersSubscription("refresh-cache", {
				delivery: DeliveryMode.Broadcast,
			});

			async function heldOn(on: FakeBroker, to: Subscription) {
				const held: DeliveredMessage[] = [];

				await consume(on, to, (msg) => {
					held.push(msg);
					return new Promise<void>(() => {});
				});

				return held;
			}

			it("counts what a subscription was delivered and not what waits for a slot", async () => {
				await heldOn(broker, competing);
				await broker.publish(orders, Uint8Array.of(1), eventId);
				await broker.publish(orders, Uint8Array.of(2), eventId);

				expect(server.pendingDeliveries(competing)).toBe(1);
			});

			it("stops counting an acknowledged delivery", async () => {
				const held = await heldOn(broker, competing);
				await broker.publish(orders, Uint8Array.of(1), eventId);

				await held[0].ack();

				expect(server.pendingDeliveries(competing)).toBe(0);
			});

			it("counts a delivery handed back that waits to come again", async () => {
				const held = await heldOn(broker, competing);
				await broker.publish(orders, Uint8Array.of(1), eventId);

				await held[0].nack(1_000);

				expect(server.pendingDeliveries(competing)).toBe(1);
			});

			it("counts each instance's broadcast deliveries apart", async () => {
				await heldOn(broker, broadcast);
				await consumeOn(second, broadcast);
				await broker.publish(orders, Uint8Array.of(1), eventId);
				await second.idle();

				expect([
					server.pendingDeliveries(broadcast, INSTANCE),
					server.pendingDeliveries(broadcast, SECOND_INSTANCE),
				]).toEqual([1, 0]);
			});
		});

		describe("when observing the broadcast positions of a topic", () => {
			const broadcast = ordersSubscription("refresh-cache", {
				delivery: DeliveryMode.Broadcast,
				slots: 1,
			});

			async function observed(on: FakeBroker) {
				const { positions } = await on.retention.observePositions(orders);
				return positions.map(({ subscription, instanceId, activity }) => [
					subscription.key(),
					instanceId,
					activity,
				]);
			}

			it("shows a position whose deliveries fill its slots idle since its last delivery, and one with a free slot as reading", async () => {
				await consume(broker, broadcast, () => new Promise<void>(() => {}));
				await consumeOn(second, broadcast);
				await broker.publish(orders, Uint8Array.of(1), eventId);
				await second.idle();

				clock.advance(7_000);

				expect(await observed(second)).toEqual([
					[broadcast.key(), INSTANCE, { kind: "idle", idleMs: 7_000 }],
					[broadcast.key(), SECOND_INSTANCE, { kind: "idle", idleMs: 0 }],
				]);
			});

			it("counts a position's idle time from the last extension of a delivery it holds", async () => {
				const held: DeliveredMessage[] = [];
				await consume(broker, broadcast, (msg) => {
					held.push(msg);
					return new Promise<void>(() => {});
				});
				await broker.publish(orders, Uint8Array.of(1), eventId);
				clock.advance(3_000);

				await held[0].extend();
				clock.advance(2_000);

				expect(await observed(second)).toEqual([
					[broadcast.key(), INSTANCE, { kind: "idle", idleMs: 2_000 }],
				]);
			});

			it("counts the idle time of a position with a free slot from when its connection is dropped", async () => {
				await consumeOn(broker, broadcast);
				clock.advance(3_000);

				broker.dropConnection();
				clock.advance(2_000);

				expect(await observed(second)).toEqual([
					[broadcast.key(), INSTANCE, { kind: "idle", idleMs: 2_000 }],
				]);
			});

			it("counts the idle time of a position whose deliveries fill its slots from its last delivery, though its connection is dropped since", async () => {
				await consume(broker, broadcast, () => new Promise<void>(() => {}));
				await broker.publish(orders, Uint8Array.of(1), eventId);
				clock.advance(3_000);

				broker.dropConnection();
				clock.advance(2_000);

				expect(await observed(second)).toEqual([
					[broadcast.key(), INSTANCE, { kind: "idle", idleMs: 5_000 }],
				]);
			});

			it("shows a position with a free slot as reading once its connection is restored", async () => {
				await consumeOn(broker, broadcast);
				broker.dropConnection();
				clock.advance(2_000);

				broker.restoreConnection();

				expect(await observed(second)).toEqual([
					[broadcast.key(), INSTANCE, { kind: "idle", idleMs: 0 }],
				]);
			});

			it("names the same connection on each read while it stays connected", async () => {
				const first = await second.retention.observePositions(orders);

				const next = await second.retention.observePositions(orders);

				expect(next.connection).toBe(first.connection);
			});

			it("names another connection once its connection is restored", async () => {
				const first = await second.retention.observePositions(orders);
				second.dropConnection();
				second.restoreConnection();

				const next = await second.retention.observePositions(orders);

				expect(next.connection).not.toBe(first.connection);
			});

			it("shows no competing position", async () => {
				await consumeOn(broker, ordersSubscription("charge"));

				expect(await observed(second)).toEqual([]);
			});

			it("ends only the consumer of the instance whose position it deletes as lost", async () => {
				const first = await consume(broker, broadcast, async () => {});
				const kept = await consume(second, broadcast, async () => {});

				await second.retention.deleteInstancePosition({
					subscription: broadcast,
					instanceId: INSTANCE,
				});

				expect([
					first.lifetime.state,
					kept.lifetime.state,
					await observed(second),
				]).toEqual([
					{
						status: "terminal",
						reason: "lost",
						cause: expect.any(TopologyLostError),
					},
					{ status: "running" },
					[[broadcast.key(), SECOND_INSTANCE, { kind: "idle", idleMs: 0 }]],
				]);
			});

			it("remembers an instance's position as removed once deleted, though the instance creates it again", async () => {
				await consume(broker, broadcast, async () => {});
				await second.retention.deleteInstancePosition({
					subscription: broadcast,
					instanceId: INSTANCE,
				});

				await consume(broker, broadcast, async () => {});

				expect(
					broker.server.instancePositionRemoved({
						subscription: broadcast,
						instanceId: INSTANCE,
					}),
				).toBe(true);
			});

			it("shows a position no one deleted as not removed", async () => {
				await consume(broker, broadcast, async () => {});

				expect(
					broker.server.instancePositionRemoved({
						subscription: broadcast,
						instanceId: INSTANCE,
					}),
				).toBe(false);
			});

			it("shows each instance's position as removed once flume deletes the subscription's position", async () => {
				await consume(broker, broadcast, async () => {});
				await consume(second, broadcast, async () => {});

				await second.topology.deletePosition(broadcast);

				expect(
					[INSTANCE, SECOND_INSTANCE].map((instanceId) =>
						broker.server.instancePositionRemoved({
							subscription: broadcast,
							instanceId,
						}),
					),
				).toEqual([true, true]);
			});
		});

		it("records what either instance publishes", async () => {
			await second.publish(orders, Uint8Array.of(1), eventId);

			expect(broker.publishedTo(orders).map((m) => m.body)).toEqual([
				Uint8Array.of(1),
			]);
		});
	});

	describe("when flume deletes a topic", () => {
		it("keeps no gap totals of its subscriptions", async () => {
			const charge = ordersSubscription("charge");
			broker.server.createTopic(orders);
			broker.server.createPosition(charge, "new");
			await broker.publish(orders, Uint8Array.of(1), eventId);
			await broker.retention.sweep({
				topic: orders,
				strategy: "window",
				cutoffMs: clock.now().getTime() + 1,
				periodMs: 60_000,
				signal: new AbortController().signal,
				counted: () => {},
				parkings: [],
				expired: () => {},
			});

			await broker.topology.deleteTopic(orders);

			expect(await broker.retention.gaps(orders)).toEqual([]);
		});
	});

	describe("when a resource is deleted outside flume", () => {
		const lost = {
			status: "terminal",
			reason: "lost",
			cause: expect.any(TopologyLostError),
		} as const;

		it("ends each consumer of a deleted topic as lost", async () => {
			const sibling = await consume(
				broker,
				billingSubscription({ topic: "user.created", name: "audit" }),
				async () => {},
			);

			broker.server.deleteTopic(sub.topic);

			expect(sibling.lifetime.state).toEqual(lost);
		});

		it("leaves the consumers of another topic running", async () => {
			const other = await consume(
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
			broker.server.deleteTopic(orders);

			const error = await rejectionOf(
				broker.publish(orders, Uint8Array.of(1), eventId),
			);

			expect([error, broker.publishedTo(orders)]).toEqual([
				new PublishRejectedError("lost", eventId),
				[],
			]);
		});

		it("accepts a publish to a deleted topic once it is created again", async () => {
			broker.server.deleteTopic(orders);
			broker.server.createTopic(orders);

			await broker.publish(orders, Uint8Array.of(1), eventId);

			expect(broker.publishedTo(orders)).toHaveLength(1);
		});

		it("ends the consumers of a deleted position as lost", async () => {
			const lostConsumer = await consume(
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
			const sibling = await consume(
				broker,
				billingSubscription({ topic: "user.created", name: "audit" }),
				async () => {},
			);
			await consume(
				broker,
				billingSubscription({ topic: "user.created", name: "charge" }),
				async () => {},
			);

			broker.server.deletePosition(
				billingSubscription({ topic: "user.created", name: "charge" }),
			);

			expect(sibling.lifetime.state).toEqual({ status: "running" });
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
			const first = await consume(broker, charge, async () => {});
			await first.stop();
			await broker.publish(sub.topic, Uint8Array.of(1), eventId);
			broker.server.deletePosition(charge);
			const seen: DeliveredMessage[] = [];

			await consume(broker, charge, async (msg) => {
				seen.push(msg);
			});

			expect(seen).toEqual([]);
		});

		describe("when a position starts from what its topic retains", () => {
			const charge = () =>
				billingSubscription({ topic: "user.created", name: "charge" });

			async function bodiesSeenByRetainedStart(): Promise<number[][]> {
				broker.server.createPosition(charge(), "retained");
				const seen: number[][] = [];

				await consume(broker, charge(), async (msg) => {
					seen.push([...msg.body]);
				});

				return seen;
			}

			it("offers what the topic holds", async () => {
				broker.server.createTopic(sub.topic);
				await broker.publish(sub.topic, Uint8Array.of(1), eventId);

				expect(await bodiesSeenByRetainedStart()).toEqual([[1]]);
			});

			it("offers nothing a deleted topic held once it is created again", async () => {
				broker.server.createTopic(sub.topic);
				await broker.publish(sub.topic, Uint8Array.of(1), eventId);
				broker.server.deleteTopic(sub.topic);
				broker.server.createTopic(sub.topic);

				expect(await bodiesSeenByRetainedStart()).toEqual([]);
			});
		});

		it("removes a deleted position", () => {
			broker.server.createPosition(sub, "new");

			broker.server.deletePosition(sub);

			expect(broker.server.inspectPosition(sub)).toEqual({
				kind: "absent",
				lost: ["messages"],
			});
		});
	});

	describe("when holding publishes", () => {
		beforeEach(() => broker.holdPublishes());

		afterEach(() => {
			for (const held of broker.heldPublishes) held.confirm();
		});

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
