import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
	EventId,
	SystemClock,
	SystemRandom,
	TopologyLostError,
} from "@joaofnds/flume";
import { DeliveredMessage, Subscription } from "@joaofnds/flume/adapter";
import {
	consumerTerms,
	createFlumeInstance,
	DEFAULT_LEASE_MS,
} from "@joaofnds/flume/adapter/testing";
import { FakeClock } from "@joaofnds/flume/testing";
import {
	disposeInTurn,
	FaultProxy,
	frameMover,
	pollUntil,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import { ParkWaitExceededError } from "../../src/park-wait-exceeded-error";
import { RedisBroker } from "../../src/redis-broker";
import {
	DEAD_LETTER_FIELD,
	ENVELOPE_FIELD,
	parkingStreamKey,
	redriveStreamKey,
	subscriptionEntryKey,
	topicStreamKey,
} from "../../src/redis-keys";
import { brokerUrl } from "../broker-url";
import { BillingInstances } from "../support/billing-instances";
import { chargeOf } from "../support/charge-of";
import { GatedParkingHandler } from "../support/gated-parking-handler";
import { InspectedServer } from "../support/inspected-server";
import { OccupiedTransactions } from "../support/occupied-transactions";
import { OpenedBrokers } from "../support/opened-brokers";
import { RecordingDeliveries } from "../support/recording-deliveries";
import { uniqueTopic } from "../support/unique-topic";

const random = new SystemRandom();
const unbounded = new AbortController().signal;
const systemClock = new SystemClock();
const EVENT_ID = new EventId({ producer: "billing", value: "e-1" });
const ENDED_AS_LOST = expect.objectContaining({
	status: "terminal",
	reason: "lost",
	cause: expect.any(TopologyLostError),
});

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers({ clock: systemClock, random });
	const instances = new BillingInstances();

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterEach(() => disposeInTurn(instances, brokers));

	afterAll(() => server.disconnect());

	describe("consume", () => {
		describe("when it parks a delivery", () => {
			const FRAME = new Uint8Array([0xff, 0xfe, 7]);

			it("stores its dead letter in the subscription's parking stream and acknowledges it, together", async () => {
				const { sub, msg } = await brokers.hold();

				const hold = await msg.park(FRAME, unbounded);

				expect({
					hold,
					parked: await server.parking.parkedFrames(sub),
					pending: await server.groupOf(sub).pendingEntries(msg.id),
				}).toEqual({
					hold: "held",
					parked: [{ "dead-letter": Buffer.from(FRAME) }],
					pending: [],
				});
			});

			it("leaves the server no key it did not hold before", async () => {
				const { topic, msg } = await brokers.hold();
				const held = await server.keysOf(topic);

				await msg.park(FRAME, unbounded);
				await pollUntil(
					"the mark of its park expires",
					async () => {
						const keys = await server.keysOf(topic);
						return keys.length === held.length;
					},
					5_000,
					systemClock,
				);

				expect(await server.keysOf(topic)).toEqual(held);
			});

			it("leaves no timer behind", async () => {
				const clock = new FakeClock();
				const held = await brokers.hold({
					instance: createFlumeInstance({ clock, random }),
				});
				const before = clock.pendingTimers;

				await held.msg.park(FRAME, unbounded);

				expect(clock.pendingTimers).toBe(before);
			});

			describe("when another holder claimed it since", () => {
				it("reports it fenced and stores nothing", async () => {
					const { sub, msg } = await brokers.hold();
					await server.groupOf(sub).claim(msg.id, { by: "other" });

					const hold = await msg.park(FRAME, unbounded);

					expect({
						hold,
						parked: await server.parking.parkedFrames(sub),
						deliveryCounts: await server.groupOf(sub).deliveryCounts(msg.id),
					}).toEqual({ hold: "fenced", parked: [], deliveryCounts: [2] });
				});
			});

			describe("when its parking stream was deleted", () => {
				it("stores nothing, leaves it pending and ends the subscription as lost", async () => {
					const { sub, consumer, msg } = await brokers.hold();
					await server.client.del(parkingStreamKey(sub));

					const rejection = await rejectionOf(msg.park(FRAME, unbounded));

					expect({
						rejection,
						parkingStreams: await server.client.exists(parkingStreamKey(sub)),
						deliveryCounts: await server.groupOf(sub).deliveryCounts(msg.id),
						end: await consumer.lifetime.terminal,
					}).toEqual({
						rejection: expect.any(TopologyLostError),
						parkingStreams: 0,
						deliveryCounts: [1],
						end: ENDED_AS_LOST,
					});
				});
			});

			describe("when its parking key holds something other than a stream", () => {
				it("stores nothing, leaves it pending and ends the subscription as lost", async () => {
					const { sub, consumer, msg } = await brokers.hold();
					await server.client.del(parkingStreamKey(sub));
					await server.client.set(parkingStreamKey(sub), "not a stream");

					const rejection = await rejectionOf(msg.park(FRAME, unbounded));

					expect({
						rejection,
						parkingKey: await server.client.get(parkingStreamKey(sub)),
						deliveryCounts: await server.groupOf(sub).deliveryCounts(msg.id),
						end: await consumer.lifetime.terminal,
					}).toEqual({
						rejection: expect.any(TopologyLostError),
						parkingKey: "not a stream",
						deliveryCounts: [1],
						end: ENDED_AS_LOST,
					});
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
					const parked = msg.park(FRAME, unbounded);
					await committing;
					await other.park(FRAME, unbounded);

					proxy.resume();
					const retried = proxy.stallOn("EXEC").then(() => "retried");

					expect(await Promise.race([parked, retried])).toBe("held");
				});
			});

			describe("when another holder parks it while its transaction waits", () => {
				it("reports it fenced and stores one dead letter", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const { sub, msg } = await brokers.hold({ url: proxy.url });
					const committing = proxy.stallOn("EXEC");
					const parked = msg.park(FRAME, unbounded);
					await committing;
					await server
						.groupOf(sub)
						.claim(msg.id, { by: "paused", idleMs: DEFAULT_LEASE_MS });
					const claimed = await brokers.firstDelivery(
						await brokers.connect(),
						sub,
					);
					await claimed.park(new Uint8Array([1, 2, 3]), unbounded);

					proxy.resume();

					expect([
						await parked,
						await server.parking.parkedFrames(sub),
					]).toEqual(["fenced", [{ "dead-letter": Buffer.from([1, 2, 3]) }]]);
				});
			});

			describe("when another holder parks it and one lease passes while its transaction waits", () => {
				it("reports it fenced", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const clock = new FakeClock();
					const { sub, msg } = await brokers.hold({
						instance: createFlumeInstance({ clock, random }),
						url: proxy.url,
					});
					const committing = proxy.stallOn("EXEC");
					const parked = msg.park(FRAME, unbounded);
					await committing;
					await server
						.groupOf(sub)
						.claim(msg.id, { by: "paused", idleMs: DEFAULT_LEASE_MS });
					const claimed = await brokers.firstDelivery(
						await brokers.connect(),
						sub,
					);
					await claimed.park(new Uint8Array([1, 2, 3]), unbounded);
					clock.advance(DEFAULT_LEASE_MS);

					proxy.resume();

					expect(await parked).toBe("fenced");
				});
			});

			describe("when its parking stream is deleted while its transaction waits", () => {
				it("stores its dead letter in a new parking stream", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const { sub, msg } = await brokers.hold({ url: proxy.url });
					const committing = proxy.stallOn("EXEC");
					const parked = msg.park(FRAME, unbounded);
					await committing;
					await server.client.del(parkingStreamKey(sub));

					proxy.resume();

					expect({
						hold: await parked,
						parked: await server.parking.parkedFrames(sub),
						pending: await server.groupOf(sub).pendingEntries(msg.id),
					}).toEqual({
						hold: "held",
						parked: [{ "dead-letter": Buffer.from(FRAME) }],
						pending: [],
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
					const interrupted = rejectionOf(msg.park(FRAME, unbounded));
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

					const hold = await msg.park(FRAME, unbounded);

					expect({
						hold,
						parked: await server.parking.parkedFrames(sub),
						pending: await server.groupOf(sub).pendingEntries(msg.id),
					}).toEqual({
						hold: "held",
						parked: [{ "dead-letter": Buffer.from(FRAME) }],
						pending: [],
					});
				});
			});

			describe("when one lease passes while its transaction runs", () => {
				it("reports the outcome of its transaction", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const clock = new FakeClock();
					const { sub, msg } = await brokers.hold({
						instance: createFlumeInstance({ clock, random }),
						url: proxy.url,
					});
					const committing = proxy.stallOn("EXEC");
					const parked = msg.park(FRAME, unbounded);
					await committing;

					clock.advance(DEFAULT_LEASE_MS);
					proxy.resume();

					expect({
						hold: await parked,
						pending: await server.groupOf(sub).pendingEntries(msg.id),
					}).toEqual({ hold: "held", pending: [] });
				});
			});

			describe("when it waits for the transaction connection", () => {
				it("fails once it has waited one lease, and never runs its transaction", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const clock = new FakeClock();
					const { broker, sub, msg } = await brokers.hold({
						instance: createFlumeInstance({ clock, random }),
						url: proxy.url,
					});
					const occupied = await OccupiedTransactions.start(proxy, broker);
					const parked = rejectionOf(msg.park(FRAME, unbounded));

					clock.advance(DEFAULT_LEASE_MS);
					const outcome = await parked;
					await occupied.release();

					expect({
						outcome,
						parked: await server.parking.parkedFrames(sub),
						deliveryCounts: await server.groupOf(sub).deliveryCounts(msg.id),
					}).toEqual({
						outcome: new ParkWaitExceededError(DEFAULT_LEASE_MS),
						parked: [],
						deliveryCounts: [1],
					});
				});

				it("fails once its caller gives it up, and never runs its transaction", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const { broker, sub, msg } = await brokers.hold({ url: proxy.url });
					const occupied = await OccupiedTransactions.start(proxy, broker);
					const stopping = new AbortController();
					const parked = rejectionOf(msg.park(FRAME, stopping.signal));
					const reason = new Error("the stop's deadline passed");

					stopping.abort(reason);
					const outcome = await parked;
					await occupied.release();

					expect({
						outcome,
						parked: await server.parking.parkedFrames(sub),
						deliveryCounts: await server.groupOf(sub).deliveryCounts(msg.id),
					}).toEqual({ outcome: reason, parked: [], deliveryCounts: [1] });
				});

				it("reports the lease it waited, not a longer one recorded meanwhile", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const clock = new FakeClock();
					const { topic, broker, sub } = await brokers.declare({
						instance: createFlumeInstance({ clock, random }),
						url: proxy.url,
					});
					const terms = { ...consumerTerms(sub) };
					const deliveries = new RecordingDeliveries();
					await brokers.consume(broker, sub, deliveries.deliver, terms);
					await broker.publish(topic, FRAME, EVENT_ID);
					await deliveries.untilCount(1);
					const occupied = await OccupiedTransactions.start(proxy, broker);
					const parked = rejectionOf(
						deliveries.messages[0].park(FRAME, unbounded),
					);

					terms.leaseMs = 2 * DEFAULT_LEASE_MS;
					clock.advance(DEFAULT_LEASE_MS);
					const outcome = await parked;
					await occupied.release();

					expect(outcome).toEqual(new ParkWaitExceededError(DEFAULT_LEASE_MS));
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
					const other = await brokers.connect();
					await other.parking.redrive(
						sub,
						{ limit: 1 },
						frameMover,
						new AbortController().signal,
					);
					const parked = msg.park(FRAME, unbounded);

					proxy.resume();

					const hold = await parked;
					const redriven = await redrive;

					expect({
						hold,
						moved: redriven.moved,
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
