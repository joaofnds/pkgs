import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DEFAULT_LEASE_MS, MIN_LEASE_MS } from "../domain/subscription";
import { type DeliveredMessage, SettlementUnconfirmedError } from "../index";
import { acks } from "../test-support/acks";
import { anError } from "../test-support/an-error";
import { connectedBroker } from "../test-support/connected-broker";
import { crashesAtAttempt } from "../test-support/crashes-at-attempt";
import { expiredOrder } from "../test-support/expired-order";
import { holds } from "../test-support/holds";
import { nacksAttempt } from "../test-support/nacks-attempt";
import { nextTurn } from "../test-support/next-turn";
import { ordersSubscription } from "../test-support/orders-subscription";
import { publishOrders } from "../test-support/publish-orders";
import { RecordingMember } from "../test-support/recording-member";
import { rejectionOf } from "../test-support/rejection-of";
import { FakeBroker } from "./fake-broker";
import { FakeClock } from "./fake-clock";
import { FakeServer } from "./fake-server";

const unbounded = new AbortController().signal;

describe(FakeBroker, () => {
	let clock: FakeClock;
	let broker: FakeBroker;

	beforeEach(async () => {
		clock = new FakeClock();
		broker = await connectedBroker(new FakeServer(), { clock });
	});

	describe("when routing what is published to a live topic", () => {
		let held: PromiseWithResolvers<void>;

		beforeEach(() => {
			held = Promise.withResolvers<void>();
		});

		afterEach(() => held.resolve());

		const settlements = [
			["extend", (msg: DeliveredMessage) => msg.extend()],
			["nack", (msg: DeliveredMessage) => msg.nack()],
			[
				"park",
				(msg: DeliveredMessage) => msg.park(new Uint8Array(), unbounded),
			],
		] as const;

		it("redelivers past its lease to another member a delivery whose callback still fills its holder's slots", async () => {
			const busy = await RecordingMember.join(
				broker,
				ordersSubscription("charge", { slots: 1 }),
				() => held.promise,
			);
			await publishOrders(broker, 1);
			await nextTurn();
			const other = await RecordingMember.join(
				broker,
				ordersSubscription("charge", { slots: 1 }),
			);

			clock.advance(DEFAULT_LEASE_MS);
			await nextTurn();

			expect(busy.attempts()).toEqual([[1, 1]]);
			expect(other.attempts()).toEqual([[1, 2]]);
		});

		it("redelivers a message whose delivery callback rejects as the next attempt once its lease ends", async () => {
			const charge = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
				crashesAtAttempt(1, acks),
			);
			await publishOrders(broker, 1);
			await broker.idle();

			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect(charge.attempts()).toEqual([
				[1, 1],
				[1, 2],
			]);
		});

		it("keeps a message whose delivery callback rejects until its lease ends", async () => {
			const charge = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
				async () => {
					throw new Error("handler crashed");
				},
			);
			await publishOrders(broker, 1);
			await broker.idle();

			clock.advance(DEFAULT_LEASE_MS - 1);
			await broker.idle();

			expect(charge.attempts()).toEqual([[1, 1]]);
		});

		it("keeps an extended delivery a full lease past its extension", async () => {
			const charge = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
				async () => {
					throw new Error("handler crashed");
				},
			);
			await publishOrders(broker, 1);
			await broker.idle();
			clock.advance(DEFAULT_LEASE_MS - 1);

			await charge.seen[0].extend();
			clock.advance(DEFAULT_LEASE_MS - 1);
			await broker.idle();
			const held = charge.attempts();
			clock.advance(1);
			await broker.idle();

			expect(held).toEqual([[1, 1]]);
			expect(charge.attempts()).toEqual([
				[1, 1],
				[1, 2],
			]);
		});

		it("delivers an acknowledged delivery no more once it is extended", async () => {
			const charge = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
			);
			await publishOrders(broker, 1);
			await broker.idle();

			await charge.seen[0].extend();
			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect(charge.attempts()).toEqual([[1, 1]]);
		});

		it("accepts settlement of a delivery whose callback rejected while its lease runs", async () => {
			const charge = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
				async () => {
					throw new Error("handler crashed");
				},
			);
			await publishOrders(broker, 1);
			await broker.idle();

			await charge.seen[0].ack();
			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect(charge.attempts()).toEqual([[1, 1]]);
		});

		it("redelivers a delivery held past its lease as the next attempt", async () => {
			const charge = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
				holds,
			);
			await publishOrders(broker, 1);
			await broker.idle();

			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect(charge.attempts()).toEqual([
				[1, 1],
				[1, 2],
			]);
		});

		it("keeps a held delivery with its holder until its lease ends", async () => {
			const charge = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
				holds,
			);
			await publishOrders(broker, 1);
			await broker.idle();

			clock.advance(DEFAULT_LEASE_MS - 1);
			await broker.idle();

			expect(charge.attempts()).toEqual([[1, 1]]);
		});

		it("never redelivers an acknowledged delivery once its lease ends", async () => {
			const charge = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
			);
			await publishOrders(broker, 1);
			await broker.idle();

			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect(charge.attempts()).toEqual([[1, 1]]);
		});

		it.each(settlements)(
			"finds a %s fenced once the delivery's lease ended",
			async (_, settle) => {
				const expired = await expiredOrder(broker, clock);

				const late = await settle(expired);

				expect(late).toBe("fenced");
			},
		);

		it("records no hand-back and no park a holder asks for after its lease ended", async () => {
			const expired = await expiredOrder(broker, clock);

			await expired.nack();
			await expired.park(new Uint8Array(), unbounded);

			expect(expired).toMatchObject({
				nacked: false,
				parked: undefined,
			});
		});

		it("hands a stopped member's unsettled delivery to another member once its lease ends", async () => {
			const holding = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
				holds,
			);
			await publishOrders(broker, 1);
			const surviving = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
			);
			await holding.stop();

			clock.advance(DEFAULT_LEASE_MS - 1);
			await broker.idle();
			const leased = surviving.attempts();
			clock.advance(1);
			await broker.idle();

			expect({ leased, returned: surviving.attempts() }).toEqual({
				leased: [],
				returned: [[1, 2]],
			});
		});

		it("delivers no more a message its stopped holder acknowledged before another member joined", async () => {
			const holding = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
				holds,
			);
			await publishOrders(broker, 1);
			await holding.stop();

			await holding.seen[0].ack();
			const joining = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
			);
			await broker.idle();

			expect(joining.attempts()).toEqual([]);
		});

		it("finds an acknowledged delivery fenced", async () => {
			const charge = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
			);
			await publishOrders(broker, 1);
			await broker.idle();

			const again = await charge.seen[0].nack();

			expect(again).toBe("fenced");
			expect(charge.attempts()).toEqual([[1, 1]]);
		});

		describe("when a message is nacked with a retry delay", () => {
			const RETRY_DELAY_MS = 1_000;

			it("keeps the message back until its delay passes", async () => {
				const charge = await RecordingMember.join(
					broker,
					ordersSubscription("charge"),
					nacksAttempt(1, { delayMs: RETRY_DELAY_MS, otherwise: acks }),
				);
				await publishOrders(broker, 1);
				await broker.idle();

				clock.advance(RETRY_DELAY_MS - 1);
				await broker.idle();

				expect(charge.attempts()).toEqual([[1, 1]]);
			});

			it("redelivers it no more once a fenced holder acknowledges it before its delay passes", async () => {
				const charge = await RecordingMember.join(
					broker,
					ordersSubscription("charge"),
					nacksAttempt(2, { delayMs: RETRY_DELAY_MS, otherwise: holds }),
				);
				await publishOrders(broker, 1);
				await broker.idle();
				clock.advance(DEFAULT_LEASE_MS);
				await broker.idle();

				await charge.seen[0].ack();
				clock.advance(RETRY_DELAY_MS);
				await broker.idle();

				expect(charge.attempts()).toEqual([
					[1, 1],
					[1, 2],
				]);
			});

			it("redelivers the message as the next attempt once its delay passes", async () => {
				const charge = await RecordingMember.join(
					broker,
					ordersSubscription("charge"),
					nacksAttempt(1, { delayMs: RETRY_DELAY_MS, otherwise: acks }),
				);
				await publishOrders(broker, 1);
				await broker.idle();

				clock.advance(RETRY_DELAY_MS);
				await broker.idle();

				expect(charge.attempts()).toEqual([
					[1, 1],
					[1, 2],
				]);
			});
		});

		describe("when a holder settles while its broker is disconnected", () => {
			const asked = [["ack", acks], ...settlements] as const;
			let charge: RecordingMember;

			beforeEach(async () => {
				charge = await RecordingMember.join(
					broker,
					ordersSubscription("charge"),
					holds,
				);
				await publishOrders(broker, 1);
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
					const held = charge.attempts();

					clock.advance(1);
					await broker.idle();

					expect({ held, after: charge.attempts() }).toEqual({
						held: [[1, 1]],
						after: [
							[1, 1],
							[1, 2],
						],
					});
				},
			);
		});

		describe("when it is made", () => {
			it("holds each delivery for the lease its consumer's terms give", async () => {
				const terms = { leaseMs: DEFAULT_LEASE_MS, removesAcknowledged: false };
				const charge = await RecordingMember.join(
					broker,
					ordersSubscription("charge"),
					holds,
					terms,
				);
				terms.leaseMs = MIN_LEASE_MS;
				await publishOrders(broker, 1);
				await broker.idle();

				clock.advance(MIN_LEASE_MS);
				await broker.idle();

				expect(charge.attempts()).toEqual([
					[1, 1],
					[1, 2],
				]);
			});
		});

		describe("when a held park of the last one reaches the server late", () => {
			it("keeps the delivery with its new holder", async () => {
				const release = broker.holdParks();
				await RecordingMember.join(broker, ordersSubscription("charge"), holds);
				await publishOrders(broker, 1);
				await broker.idle();
				const parking = broker.deliveries[0].park(new Uint8Array(), unbounded);
				clock.advance(DEFAULT_LEASE_MS);
				await broker.idle();

				release();

				expect([await parking, await broker.deliveries[1].extend()]).toEqual([
					"fenced",
					"held",
				]);
			});
		});

		describe("when a held extension reaches the server after its lease ended", () => {
			it("finds the delivery fenced", async () => {
				await RecordingMember.join(broker, ordersSubscription("charge"), holds);
				await publishOrders(broker, 1);
				await broker.idle();
				const release = broker.deliveries[0].holdExtensions();
				const extending = broker.deliveries[0].extend();
				clock.advance(DEFAULT_LEASE_MS);

				release();

				expect(await extending).toBe("fenced");
			});
		});

		describe("when the connection drops before it reaches the server", () => {
			it("fails a held extension as unconfirmed", async () => {
				await RecordingMember.join(broker, ordersSubscription("charge"), holds);
				await publishOrders(broker, 1);
				await broker.idle();
				const [delivery] = broker.deliveries;
				const release = delivery.holdExtensions();
				const extending = rejectionOf(delivery.extend());

				broker.dropConnection();
				release();

				expect(await extending).toEqual(anError(SettlementUnconfirmedError));
			});
		});

		describe("when a fenced holder acknowledges it", () => {
			it("settles the message for every holder", async () => {
				const charge = await RecordingMember.join(
					broker,
					ordersSubscription("charge"),
					holds,
				);
				await publishOrders(broker, 1);
				await broker.idle();
				clock.advance(DEFAULT_LEASE_MS);
				await broker.idle();

				await charge.seen[0].ack();
				const current = await charge.seen[1].nack();
				clock.advance(DEFAULT_LEASE_MS);
				await broker.idle();

				expect(current).toBe("fenced");
				expect(charge.attempts()).toEqual([
					[1, 1],
					[1, 2],
				]);
			});
		});
	});
});
