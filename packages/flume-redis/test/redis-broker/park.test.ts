import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
	DeliveredMessage,
	Subscription,
	SystemClock,
	TopologyLostError,
} from "@joaofnds/flume";
import { DEFAULT_LEASE_MS, FakeClock } from "@joaofnds/flume/testing";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";
import { ParkWaitExceededError } from "../../src/park-wait-exceeded-error";
import { RedisBroker } from "../../src/redis-broker";
import {
	DEAD_LETTER_FIELD,
	ENVELOPE_FIELD,
	parkingStreamKey,
	redriveStreamKey,
	subscriptionEntryKey,
	topicEntryKey,
	topicStreamKey,
} from "../../src/redis-keys";
import { rejectionOf } from "../../src/test-support/rejection-of";
import { brokerUrl } from "../broker-url";
import { BillingInstances } from "../support/billing-instances";
import { chargeOf } from "../support/charge-of";
import { flumeInstance } from "../support/flume-instance";
import { frameMover } from "../support/frame-mover";
import { GatedParkingHandler } from "../support/gated-parking-handler";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { uniqueTopic } from "../support/unique-topic";

const unbounded = new AbortController().signal;
const systemClock = new SystemClock();

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers();
	const instances = new BillingInstances();

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterEach(async () => {
		await instances.stop();
		await brokers.close();
	});

	afterAll(() => server.disconnect());

	describe("consume", () => {
		describe("when it parks a delivery", () => {
			const FRAME = new Uint8Array([0xff, 0xfe, 7]);

			it("stores its dead letter in the subscription's parking stream and acknowledges it, together", async () => {
				const { sub, msg } = await brokers.hold();

				const hold = await msg.park(sub.parkingAddress(), FRAME, unbounded);

				expect({
					hold,
					parked: await server.parking.parkedFrames(sub),
					pending: await server.groupOf(sub).pendingEntry(msg.id),
				}).toEqual({
					hold: "held",
					parked: [{ "dead-letter": Buffer.from(FRAME) }],
					pending: undefined,
				});
			});

			describe("when another holder claimed it since", () => {
				it("reports it fenced and stores nothing", async () => {
					const { sub, msg } = await brokers.hold();
					await server.groupOf(sub).claim(msg.id, { by: "other" });

					const hold = await msg.park(sub.parkingAddress(), FRAME, unbounded);

					expect([
						hold,
						await server.parking.parkedFrames(sub),
						(await server.groupOf(sub).pendingEntry(msg.id))?.deliveriesCounter,
					]).toEqual(["fenced", [], 2]);
				});
			});

			describe("when its parking stream was deleted", () => {
				it("stores nothing, leaves it pending and ends the subscription as lost", async () => {
					const { sub, consumer, msg } = await brokers.hold();
					await server.client.del(parkingStreamKey(sub));

					const parked = await rejectionOf(
						msg.park(sub.parkingAddress(), FRAME, unbounded),
					);

					expect([
						parked,
						await server.client.exists(parkingStreamKey(sub)),
						(await server.groupOf(sub).pendingEntry(msg.id))?.deliveriesCounter,
						await consumer.lifetime.terminal,
					]).toEqual([
						expect.any(TopologyLostError),
						0,
						1,
						expect.objectContaining({
							status: "terminal",
							reason: "lost",
							cause: expect.any(TopologyLostError),
						}),
					]);
				});
			});

			describe("when its parking key holds something other than a stream", () => {
				it("stores nothing, leaves it pending and ends the subscription as lost", async () => {
					const { sub, consumer, msg } = await brokers.hold();
					await server.client.del(parkingStreamKey(sub));
					await server.client.set(parkingStreamKey(sub), "not a stream");

					const parked = await rejectionOf(
						msg.park(sub.parkingAddress(), FRAME, unbounded),
					);

					expect([
						parked,
						await server.client.get(parkingStreamKey(sub)),
						(await server.groupOf(sub).pendingEntry(msg.id))?.deliveriesCounter,
						await consumer.lifetime.terminal,
					]).toEqual([
						expect.any(TopologyLostError),
						"not a stream",
						1,
						expect.objectContaining({
							status: "terminal",
							reason: "lost",
							cause: expect.any(TopologyLostError),
						}),
					]);
				});
			});

			describe.each([
				{
					other: "another delivery of its stream",
					key: (sub: Subscription) => topicStreamKey(sub.topic),
					id: () => "*",
				},
				{
					other: "a delivery with its id on the redrive stream",
					key: redriveStreamKey,
					id: (msg: DeliveredMessage) => msg.id,
				},
			])("when $other is parked while its transaction waits", ({ key, id }) => {
				it("parks it in that one transaction", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const { sub, consumer, msg } = await brokers.hold({ url: proxy.url });
					await consumer.stop();
					await server.client.xAdd(key(sub), id(msg), {
						[ENVELOPE_FIELD]: Buffer.from([9]),
					});
					const other = await brokers.firstDelivery(
						await brokers.connect(),
						sub,
					);
					const committing = proxy.stallOn("EXEC");
					const parked = msg.park(sub.parkingAddress(), FRAME, unbounded);
					await committing;
					await other.park(sub.parkingAddress(), FRAME, unbounded);

					proxy.resume();
					const retried = proxy.stallOn("EXEC").then(() => "retried");

					expect(await Promise.race([parked, retried])).toBe("held");

					proxy.resume();
				});
			});

			describe("when another holder parks it while its transaction waits", () => {
				it("reports it fenced and stores one dead letter", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const { sub, msg } = await brokers.hold({ url: proxy.url });
					const committing = proxy.stallOn("EXEC");
					const parked = msg.park(sub.parkingAddress(), FRAME, unbounded);
					await committing;
					await server
						.groupOf(sub)
						.claim(msg.id, { by: "paused", idleMs: DEFAULT_LEASE_MS });
					const claimed = await brokers.firstDelivery(
						await brokers.connect(),
						sub,
					);
					await claimed.park(
						sub.parkingAddress(),
						new Uint8Array([1, 2, 3]),
						unbounded,
					);

					proxy.resume();

					expect([
						await parked,
						await server.parking.parkedFrames(sub),
					]).toEqual(["fenced", [{ "dead-letter": Buffer.from([1, 2, 3]) }]]);
				});
			});

			describe("when its parking stream is deleted while its transaction waits", () => {
				it("stores its dead letter in a new parking stream", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const { sub, msg } = await brokers.hold({ url: proxy.url });
					const committing = proxy.stallOn("EXEC");
					const parked = msg.park(sub.parkingAddress(), FRAME, unbounded);
					await committing;
					await server.client.del(parkingStreamKey(sub));

					proxy.resume();

					expect({
						hold: await parked,
						parked: await server.parking.parkedFrames(sub),
						pending: await server.groupOf(sub).pendingEntry(msg.id),
					}).toEqual({
						hold: "held",
						parked: [{ "dead-letter": Buffer.from(FRAME) }],
						pending: undefined,
					});
				});
			});

			describe("when the connection drops between its watch and its transaction", () => {
				it("parks it once the connection is back", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const { broker, sub, msg } = await brokers.hold({
						url: proxy.url,
					});
					const watching = proxy.stallOn("\r\nTYPE\r\n");
					const interrupted = rejectionOf(
						msg.park(sub.parkingAddress(), FRAME, unbounded),
					);
					await watching;
					proxy.sever();
					proxy.resume();
					await interrupted;
					await pollUntil(
						"the broker reads connected",
						() => broker.connected,
						5_000,
						systemClock,
					);

					const hold = await msg.park(sub.parkingAddress(), FRAME, unbounded);

					expect({
						hold,
						parked: await server.parking.parkedFrames(sub),
						pending: await server.groupOf(sub).pendingEntry(msg.id),
					}).toEqual({
						hold: "held",
						parked: [{ "dead-letter": Buffer.from(FRAME) }],
						pending: undefined,
					});
				});
			});

			describe("when one lease passes while its transaction runs", () => {
				it("reports the outcome of its transaction", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const clock = new FakeClock();
					const { sub, msg } = await brokers.hold({
						instance: flumeInstance(clock),
						url: proxy.url,
					});
					const committing = proxy.stallOn("EXEC");
					const parked = msg.park(sub.parkingAddress(), FRAME, unbounded);
					await committing;

					clock.advance(DEFAULT_LEASE_MS);
					proxy.resume();

					expect({
						hold: await parked,
						pending: await server.groupOf(sub).pendingEntry(msg.id),
					}).toEqual({ hold: "held", pending: undefined });
				});
			});

			describe("when it waits for the transaction connection", () => {
				it("fails once it has waited one lease, and never runs its transaction", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const clock = new FakeClock();
					const { broker, sub, msg } = await brokers.hold({
						instance: flumeInstance(clock),
						url: proxy.url,
					});
					const occupied = { kind: "topic", topic: uniqueTopic() } as const;
					const occupying = proxy.stallOn(topicEntryKey(occupied.topic));
					const released = broker.topology.replaceEntry(occupied, {
						current: FRAME,
						next: FRAME,
					});
					await occupying;
					const parked = rejectionOf(
						msg.park(sub.parkingAddress(), FRAME, unbounded),
					);

					clock.advance(DEFAULT_LEASE_MS);
					const outcome = await parked;
					proxy.resume();
					await released;
					await broker.topology.replaceEntry(occupied, {
						current: FRAME,
						next: FRAME,
					});

					expect([
						outcome,
						await server.parking.parkedFrames(sub),
						(await server.groupOf(sub).pendingEntry(msg.id))?.deliveriesCounter,
					]).toEqual([new ParkWaitExceededError(DEFAULT_LEASE_MS), [], 1]);
				});

				it("goes before the retry of a redrive whose transaction another redrive voided", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const { broker, sub, msg } = await brokers.hold({ url: proxy.url });
					await server.client.xAdd(parkingStreamKey(sub), "*", {
						[DEAD_LETTER_FIELD]: "first",
					});
					const committing = proxy.stallOn("EXEC");
					const redrive = broker.parking.redrive(
						sub,
						{ limit: 10 },
						frameMover,
						new AbortController().signal,
					);
					await committing;
					await server.client.xAdd(parkingStreamKey(sub), "*", {
						[DEAD_LETTER_FIELD]: "second",
					});
					await (
						await brokers.connect()
					).parking.redrive(
						sub,
						{ limit: 1 },
						frameMover,
						new AbortController().signal,
					);
					const parked = msg.park(sub.parkingAddress(), FRAME, unbounded);

					proxy.resume();

					expect({
						hold: await parked,
						moved: (await redrive).moved,
					}).toEqual({ hold: "held", moved: 2 });
				});
			});
		});
	});

	describe("when a park finds its subscription's parking stream gone and its entry a tombstone", () => {
		it("stores nothing and ends the subscription as retired", async () => {
			const topic = uniqueTopic();
			const charge = chargeOf(topic);
			const handler = new GatedParkingHandler();
			const flume = instances.open();
			flume.topic(topic.name);
			const subscription = flume.on(
				{ topic: topic.name, subscription: "charge" },
				handler,
			);
			await flume.start();
			await flume.emit(topic.name, "order-1");
			await handler.held;
			await server.entries.retire(subscriptionEntryKey(charge));
			await server.client.del(parkingStreamKey(charge));

			handler.fail();
			const outcome = await subscription.terminal;

			expect({
				outcome,
				parking: await server.client.exists(parkingStreamKey(charge)),
			}).toEqual({
				outcome: expect.objectContaining({
					status: "terminal",
					reason: "retired",
				}),
				parking: 0,
			});
		});
	});
});
