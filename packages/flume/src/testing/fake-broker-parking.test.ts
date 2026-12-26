import { beforeEach, describe, expect, it } from "bun:test";

import { SettlementUnconfirmedError, UnlistedPositionError } from "../adapter";
import { DEFAULT_LEASE_MS } from "../domain/subscription";
import { Topic, TopologyLostError } from "../index";
import { RunningConsumer } from "../ports/consumer";
import { anError } from "../test-support/an-error";
import { connectedBroker } from "../test-support/connected-broker";
import { consumeDeclared } from "../test-support/consume-declared";
import { holds } from "../test-support/holds";
import { MOVE_EVERY_FRAME } from "../test-support/move-every-frame";
import { ordersSubscription } from "../test-support/orders-subscription";
import { outcomeOf } from "../test-support/outcome-of";
import { publishOrders } from "../test-support/publish-orders";
import { RecordingMember } from "../test-support/recording-member";
import { rejectionOf } from "../test-support/rejection-of";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { FakeBroker } from "./fake-broker";
import { FakeClock } from "./fake-clock";
import { FakeServer } from "./fake-server";

const unbounded = new AbortController().signal;

describe(FakeBroker, () => {
	let clock: FakeClock;
	let server: FakeServer;
	let broker: FakeBroker;

	beforeEach(async () => {
		clock = new FakeClock();
		server = new FakeServer();
		server.state.createTopic(new Topic("orders"));
		broker = await connectedBroker(server, { clock });
	});

	describe("when routing what is published to a live topic", () => {
		it("delivers as attempt 1 what a redrive moved while the subscription's position was lost, once a create makes the position again", async () => {
			const audit = ordersSubscription("audit");
			broker.server.createPosition(audit, "new");
			broker.server.recordParked(audit, Uint8Array.of(5));
			broker.server.deletePosition(audit);
			await broker.parking.redrive(
				audit,
				{ limit: 10 },
				MOVE_EVERY_FRAME,
				new AbortController().signal,
			);

			broker.server.createPosition(audit, "new");
			const late = await RecordingMember.join(broker, audit);
			await broker.idle();

			expect(late.attempts()).toEqual([[5, 1]]);
		});

		it("delivers only once what a redrive moved while the subscription's position was lost", async () => {
			const audit = ordersSubscription("audit");
			server.state.recordParked(audit, Uint8Array.of(5));
			await broker.parking.redrive(
				audit,
				{ limit: 10 },
				MOVE_EVERY_FRAME,
				unbounded,
			);
			await RecordingMember.join(broker, audit);
			await broker.idle();
			server.state.deletePosition(audit);

			const recreated = await RecordingMember.join(broker, audit);
			await broker.idle();

			expect(recreated.attempts()).toEqual([]);
		});

		it("never redelivers a parked delivery once its lease ends", async () => {
			const charge = await RecordingMember.join(
				broker,
				ordersSubscription("charge"),
				async (msg) => {
					await msg.park(msg.body, unbounded);
				},
			);
			await publishOrders(broker, 1);
			await broker.idle();

			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect(charge.attempts()).toEqual([[1, 1]]);
		});

		it("stores no dead letter for a park whose connection drops before the write", async () => {
			const charge = ordersSubscription("charge");
			const write = broker.holdParks();
			const holding = await RecordingMember.join(broker, charge, holds);
			await publishOrders(broker, 1);
			await broker.idle();
			const parking = rejectionOf(
				holding.seen[0].park(new Uint8Array(), unbounded),
			);

			broker.dropConnection();
			write();

			expect(await parking).toEqual(anError(SettlementUnconfirmedError));
			expect(broker.server.parkedBy(charge)).toEqual([]);
		});

		it("parks a delivery in its subscription's parking", async () => {
			const charge = ordersSubscription("charge");
			await RecordingMember.join(broker, charge, async (msg) => {
				await msg.park(msg.body, unbounded);
				await msg.ack();
			});

			await publishOrders(broker, 1);
			await broker.idle();

			expect(broker.server.parkedBy(charge)).toEqual([Uint8Array.of(1)]);
		});

		it("keeps in a sweep a dead letter parked at the cutoff", () => {
			const charge = ordersSubscription("charge");
			server.state.park(charge, Uint8Array.of(5), {
				delivery: "topic:1",
				parkedAtMs: 1_000,
			});

			expect(server.state.expireParked(charge, 1_000)).toBe(0);
		});

		describe("when a page starts after a position it never listed", () => {
			it.each(["-1", "01", "1.5", "nine", "9007199254740993"])(
				"refuses to list after %p",
				async (after) => {
					const listing = broker.parking.list(
						ordersSubscription("charge"),
						{ after, limit: 10 },
						unbounded,
					);

					expect(await rejectionOf(listing)).toEqual(
						anError(UnlistedPositionError, { position: after }),
					);
				},
			);
		});

		describe("when the server refuses the write of a park", () => {
			const charge = ordersSubscription("charge");
			const refused = new Error("parking refused");
			let parks: unknown[];
			let charging: RecordingMember;

			beforeEach(async () => {
				parks = [];
				const allow = server.state.refuseParkingWith(charge, refused);
				charging = await RecordingMember.join(broker, charge, async (msg) => {
					parks.push(await outcomeOf(msg.park(msg.body, unbounded)));
				});
				await publishOrders(broker, 1);
				await broker.idle();
				allow();
			});

			it("rejects the park with the refusal and stores no dead letter", () => {
				expect([parks, broker.server.parkedBy(charge)]).toEqual([
					[refused],
					[],
				]);
			});

			it("redelivers the delivery once its lease ends", async () => {
				clock.advance(DEFAULT_LEASE_MS);
				await broker.idle();

				expect(charging.attempts()).toEqual([
					[1, 1],
					[1, 2],
				]);
			});
		});

		describe("when the server stores a park without acknowledging it", () => {
			const charge = ordersSubscription("charge");
			const refused = new Error("acknowledgement refused");
			let parks: unknown[];
			let charging: RecordingMember;

			beforeEach(async () => {
				parks = [];
				broker.failParkAcknowledgementsWith(refused);
				charging = await RecordingMember.join(broker, charge, async (msg) => {
					parks.push(await rejectionOf(msg.park(msg.body, unbounded)));
				});
				await publishOrders(broker, 1);
				await broker.idle();
			});

			it("rejects the park with the failure", () => {
				expect(parks).toEqual([refused]);
			});

			it("redelivers the delivery once its lease ends", async () => {
				clock.advance(DEFAULT_LEASE_MS);
				await broker.idle();

				expect(charging.attempts()).toEqual([
					[1, 1],
					[1, 2],
				]);
			});

			it("holds the delivery parked once however often it parks again", async () => {
				clock.advance(DEFAULT_LEASE_MS);
				await broker.idle();

				expect(broker.server.parkedBy(charge)).toHaveLength(1);
			});
		});

		describe("when a park's acknowledgement is lost", () => {
			const charge = ordersSubscription("charge");
			let settling: AbortController;
			let park: Promise<unknown>;

			beforeEach(async () => {
				broker.loseParkAcknowledgements();
				settling = new AbortController();
				const charging = await RecordingMember.join(
					broker,
					charge,
					async () => {},
				);
				await publishOrders(broker, 1);
				await broker.idle();
				const [msg] = charging.seen;

				park = rejectionOf(msg.park(msg.body, settling.signal));
			});

			it("leaves the park undecided until its signal aborts", async () => {
				expect(await settlesWithinATurn(park)).toBe(false);
			});

			it("rejects the park as unconfirmed once its signal aborts", async () => {
				settling.abort();

				expect(await park).toEqual(anError(SettlementUnconfirmedError));
			});

			it("keeps the delivery pending beside its dead letter", async () => {
				settling.abort();
				await park;

				expect([
					broker.server.parkedBy(charge).length,
					broker.server.pendingDeliveries(charge),
				]).toEqual([1, 1]);
			});
		});

		describe("when the subscription's parking was deleted", () => {
			it("reads the position as absent, its parking lost", () => {
				const charge = ordersSubscription("charge");
				server.state.createPosition(charge, "new");

				server.state.deleteParking(charge);

				expect(server.state.inspectPosition(charge)).toEqual({
					kind: "absent",
					lost: ["parking"],
				});
			});

			describe("when the position is created again", () => {
				it("holds nothing the deleted parking held", async () => {
					const charge = ordersSubscription("charge");
					server.state.createPosition(charge, "new");
					server.state.recordParked(charge, Uint8Array.of(5));
					server.state.deleteParking(charge);

					server.state.createPosition(charge, "new");

					expect({
						position: server.state.inspectPosition(charge).kind,
						parked: server.state.parkedBy(charge),
					}).toEqual({ position: "present", parked: [] });
				});

				it("parks again a delivery whose dead letter was in the deleted parking", () => {
					const charge = ordersSubscription("charge");
					const frame = Uint8Array.of(5);
					const park = { delivery: "topic:1", parkedAtMs: 0 };
					server.state.createPosition(charge, "new");
					server.state.park(charge, frame, park);
					server.state.deleteParking(charge);
					server.state.createPosition(charge, "new");

					server.state.park(charge, frame, park);

					expect(server.state.parkedBy(charge)).toEqual([frame]);
				});
			});

			describe("when a delivery is parked", () => {
				const charge = ordersSubscription("charge");
				let parks: unknown[];
				let parking: RunningConsumer;

				beforeEach(async () => {
					parks = [];
					parking = await consumeDeclared(broker, charge, async (msg) => {
						parks.push(await rejectionOf(msg.park(msg.body, unbounded)));
					});
					server.state.deleteParking(charge);

					await publishOrders(broker, 1);
					await broker.idle();
				});

				it("fails the park with TopologyLostError", () => {
					expect(parks).toEqual([expect.any(TopologyLostError)]);
				});

				it("ends the consumer as lost", () => {
					expect(parking.lifetime.state).toEqual({
						status: "terminal",
						reason: "lost",
						cause: expect.any(TopologyLostError),
					});
				});

				it("redelivers the delivery once its lease ends", async () => {
					const later = await RecordingMember.join(broker, charge, holds);

					clock.advance(DEFAULT_LEASE_MS);
					await broker.idle();

					expect(later.attempts()).toEqual([[1, 2]]);
				});
			});
		});

		describe("when flume deletes a position", () => {
			it("deletes what a redrive moved and no consumer read", async () => {
				const audit = ordersSubscription("audit");
				broker.server.createPosition(audit, "new");
				broker.server.recordParked(audit, Uint8Array.of(5));
				broker.server.deletePosition(audit);
				await broker.parking.redrive(
					audit,
					{ limit: 10 },
					MOVE_EVERY_FRAME,
					new AbortController().signal,
				);

				await broker.topology.deletePosition(audit);
				broker.server.createPosition(audit, "new");
				const late = await RecordingMember.join(broker, audit);
				await broker.idle();

				expect(late.attempts()).toEqual([]);
			});

			it("deletes the subscription's parked messages", async () => {
				const charge = ordersSubscription("charge");
				await RecordingMember.join(broker, charge, async (msg) => {
					await msg.park(msg.body, unbounded);
				});
				await publishOrders(broker, 1);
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
	});
});
