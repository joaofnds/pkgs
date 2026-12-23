import { beforeEach, describe, expect, it } from "bun:test";
import { DEFAULT_LEASE_MS } from "../domain/subscription";
import { SettlementUnconfirmedError, TopologyLostError } from "../index";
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
		broker = await connectedBroker(server, { clock });
	});

	describe("when routing what is published to a live topic", () => {
		it("keeps what a redrive moves while the subscription's position is lost, and delivers it as attempt 1 once a create makes the position again", async () => {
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

		it("redelivers a delivery whose parking write the server refused once its lease ends", async () => {
			const charge = ordersSubscription("charge");
			const refused = new Error("parking refused");
			const allow = server.refuseParkingWith(charge, refused);
			const parks: unknown[] = [];
			const charging = await RecordingMember.join(
				broker,
				charge,
				async (msg) => {
					parks.push(await outcomeOf(msg.park(msg.body, unbounded)));
				},
			);
			await publishOrders(broker, 1);
			await broker.idle();

			allow();
			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect([
				charging.attempts(),
				parks,
				broker.parkedBy(charge).length,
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
			const charging = await RecordingMember.join(
				broker,
				charge,
				async (msg) => {
					parks.push(await rejectionOf(msg.park(msg.body, unbounded)));
				},
			);
			await publishOrders(broker, 1);
			await broker.idle();

			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect([
				charging.attempts(),
				parks,
				broker.parkedBy(charge).length,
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
			const charging = await RecordingMember.join(
				broker,
				charge,
				async () => {},
			);
			await publishOrders(broker, 1);
			await broker.idle();
			const [msg] = charging.seen;

			const park = rejectionOf(msg.park(msg.body, settling.signal));
			const settledBefore = await settlesWithinATurn(park);
			settling.abort();

			expect({
				settledBefore,
				rejection: await park,
				parked: broker.parkedBy(charge).length,
				pending: broker.server.pendingDeliveries(charge),
			}).toEqual({
				settledBefore: false,
				rejection: expect.any(SettlementUnconfirmedError),
				parked: 1,
				pending: 1,
			});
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
			expect(broker.parkedBy(charge)).toEqual([]);
		});

		it("parks a delivery in its subscription's parking", async () => {
			const charge = ordersSubscription("charge");
			await RecordingMember.join(broker, charge, async (msg) => {
				await msg.park(msg.body, unbounded);
				await msg.ack();
			});

			await publishOrders(broker, 1);
			await broker.idle();

			expect(broker.parkedBy(charge)).toEqual([Uint8Array.of(1)]);
		});

		describe("when the subscription's parking was deleted", () => {
			it("fails a park with TopologyLostError, ends its consumer as lost and redelivers the delivery once its lease ends", async () => {
				const charge = ordersSubscription("charge");
				const parks: unknown[] = [];
				const parking = await consumeDeclared(broker, charge, async (msg) => {
					parks.push(await rejectionOf(msg.park(msg.body, unbounded)));
				});
				server.deleteParking(charge);
				await publishOrders(broker, 1);
				await broker.idle();
				const later = await RecordingMember.join(broker, charge, holds);

				clock.advance(DEFAULT_LEASE_MS);
				await broker.idle();

				expect([parks, parking.lifetime.state, later.attempts()]).toEqual([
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
				await RecordingMember.join(broker, charge, async (msg) => {
					await msg.park(msg.body, unbounded);
				});
				await publishOrders(broker, 1);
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
