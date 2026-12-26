import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

import {
	DeliveryMode,
	EventId,
	PublishRefusedError,
	Retention,
	SystemClock,
	SystemRandom,
	Topic,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import {
	disposeInTurn,
	pollUntil,
	rejectionOf,
	untilStored,
} from "@joaofnds/flume-test-support";
import { SweepRefusedError } from "@joaofnds/flume/adapter";
import { createFlumeInstance } from "@joaofnds/flume/adapter/testing";
import { FakeClock, RecordingHandler } from "@joaofnds/flume/testing";

import { RedisBroker } from "../../src/redis-broker";
import { sweepIntentKey, topicStreamKey } from "../../src/redis-keys";
import { BillingInstances } from "../support/billing-instances";
import { chargeOf } from "../support/charge-of";
import { claimAndRunReplied } from "../support/claim-and-run-replied";
import { errorReply } from "../support/error-reply";
import { HeldFirstOrder } from "../support/held-first-order";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { OpenedConnections } from "../support/opened-connections";
import { OpenedSweep } from "../support/opened-sweep";
import { OpenedTrims } from "../support/opened-trims";
import { ParkedOrders } from "../support/parked-orders";
import { storedUnder } from "../support/stored-under";
import { uniqueTopic } from "../support/unique-topic";
import { writeRefusal } from "../support/write-refusal";

const systemClock = new SystemClock();
const random = new SystemRandom();
const DAY_MS = 24 * 60 * 60 * 1000;
const LONG_AGO_MS = 1_000;

describe(RedisBroker, () => {
	describe("over maxmemory", () => {
		const instances = new BillingInstances();
		const brokers = new OpenedBrokers({ clock: systemClock, random });
		const trims = new OpenedTrims();
		let server: InspectedServer;

		beforeAll(async () => {
			server = await InspectedServer.connect();
		});

		afterEach(() => disposeInTurn(instances, brokers, trims));

		afterAll(() => server.disconnect());

		it("starts over the topic and subscription a deploy step declared and handles what the topic holds", async () => {
			const topic = `orders.${random.id()}`;
			const deploy = instances.open();
			deploy.topic(topic);
			deploy.on({ topic, subscription: "charge" }, new RecordingHandler());
			await deploy.declare();
			const producer = instances.open();
			await producer.start();
			await producer.emit(topic, 1);
			await using _ = await server.faults.overMaxmemory();
			const handler = new RecordingHandler();
			const app = instances.open();
			app.topic(topic);
			app.on({ topic, subscription: "charge" }, handler);

			await app.start();

			await pollUntil(
				"the subscription handles the event",
				() => handler.events.length > 0,
				5_000,
				systemClock,
			);

			expect({
				states: app.status().subscriptions.map(({ state }) => state.status),
				handled: handler.events.map((event) => event.payload),
			}).toEqual({ states: ["running"], handled: [1] });
		});

		it("starts with the broadcast subscription whose position the server refuses waiting, and runs the others", async () => {
			const topic = `orders.${random.id()}`;
			const deploy = instances.open();
			deploy.topic(topic);
			deploy.on({ topic, subscription: "charge" }, new RecordingHandler());
			deploy.on(
				{ topic, subscription: "refresh-cache" },
				new RecordingHandler(),
				{
					delivery: DeliveryMode.Broadcast,
				},
			);
			await deploy.declare();
			await using _ = await server.faults.overMaxmemory();
			const app = instances.open();
			app.topic(topic);
			const charge = app.on(
				{ topic, subscription: "charge" },
				new RecordingHandler(),
			);
			const refresh = app.on(
				{ topic, subscription: "refresh-cache" },
				new RecordingHandler(),
				{
					delivery: DeliveryMode.Broadcast,
				},
			);

			await app.start();
			await pollUntil(
				"the other subscription runs",
				() => charge.state.status === "running",
				5_000,
				systemClock,
			);

			expect(refresh.state).toMatchObject({
				status: "waiting",
				reason: "position-refused",
			});
		});

		it("runs the broadcast subscription whose position the server refused once memory falls", async () => {
			const topic = `orders.${random.id()}`;
			const deploy = instances.open();
			deploy.topic(topic);
			deploy.on(
				{ topic, subscription: "refresh-cache" },
				new RecordingHandler(),
				{
					delivery: DeliveryMode.Broadcast,
				},
			);
			await deploy.declare();
			await using memory = await server.faults.overMaxmemory();
			const app = instances.open();
			app.topic(topic);
			const refreshed = new RecordingHandler();
			const refresh = app.on(
				{ topic, subscription: "refresh-cache" },
				refreshed,
				{ delivery: DeliveryMode.Broadcast },
			);
			await app.start();

			await memory.end();
			await pollUntil(
				"the broadcast subscription runs",
				() => refresh.state.status === "running",
				10_000,
				systemClock,
			);
			await untilStored(() => app.emit(topic, 1), 5_000, systemClock);
			await pollUntil(
				"the broadcast subscription handles the event",
				() => refreshed.events.length > 0,
				5_000,
				systemClock,
			);

			expect(refreshed.events.map((event) => event.payload)).toEqual([1]);
		});

		it("refuses a first declaration with reason memory and writes nothing", async () => {
			const topic = `orders.${random.id()}`;
			await using _ = await server.faults.overMaxmemory();
			const deploy = instances.open();
			deploy.topic(topic);
			deploy.on({ topic, subscription: "charge" }, new RecordingHandler());

			const refused = await writeRefusal(deploy.declare());

			expect({
				refused,
				stored: await storedUnder(server, new Topic(topic)),
			}).toEqual({
				refused: "memory",
				stored: [],
			});
		});

		it("keeps the server's out-of-memory error as the refusal's cause", async () => {
			const topic = `orders.${random.id()}`;
			await using _ = await server.faults.overMaxmemory();
			const deploy = instances.open();
			deploy.topic(topic);

			const refused = await rejectionOf(deploy.declare());

			expect(refused).toEqual(
				expect.objectContaining({
					constructor: TopologyWriteRefusedError,
					reason: "memory",
					cause: errorReply("OOM"),
				}),
			);
		});

		it("refuses a first declaration of a topic stream created elsewhere with reason memory and leaves the stream as it was", async () => {
			const topic = `orders.${random.id()}`;
			await server.client.xAdd(`flume:{${topic}}:stream`, "0-1", {
				flume: "declared",
			});
			const before = await storedUnder(server, new Topic(topic));
			await using _ = await server.faults.overMaxmemory();
			const deploy = instances.open();
			deploy.topic(topic);

			const refused = await writeRefusal(deploy.declare());

			expect({
				refused,
				stored: await storedUnder(server, new Topic(topic)),
			}).toEqual({
				refused: "memory",
				stored: before,
			});
		});

		it("refuses a first declaration of a subscription on a declared topic with reason memory and leaves what the topic holds", async () => {
			const topic = `orders.${random.id()}`;
			await instances.declare(topic, ["charge"]);
			const before = await storedUnder(server, new Topic(topic));
			await using _ = await server.faults.overMaxmemory();
			const deploy = instances.open();
			deploy.topic(topic);
			deploy.on({ topic, subscription: "charge" }, new RecordingHandler());
			deploy.on({ topic, subscription: "refund" }, new RecordingHandler());

			const refused = await writeRefusal(deploy.declare());

			expect({
				refused,
				stored: await storedUnder(server, new Topic(topic)),
			}).toEqual({
				refused: "memory",
				stored: before,
			});
		});

		it("refuses a first declaration of a retained subscription with reason memory and leaves what the topic holds", async () => {
			const topic = `orders.${random.id()}`;
			const retention = Retention.window({ maxAgeMs: DAY_MS });
			const owner = instances.open();
			owner.topic(topic, { retention });
			await owner.declare();
			const before = await storedUnder(server, new Topic(topic));
			await using _ = await server.faults.overMaxmemory();
			const deploy = instances.open();
			deploy.topic(topic, { retention });
			deploy.on({ topic, subscription: "archive" }, new RecordingHandler(), {
				from: "retained",
			});

			const refused = await writeRefusal(deploy.declare());

			expect({
				refused,
				stored: await storedUnder(server, new Topic(topic)),
			}).toEqual({
				refused: "memory",
				stored: before,
			});
		});

		it("refuses a reconcile with reason memory and leaves what the topic holds", async () => {
			const topic = `orders.${random.id()}`;
			await instances.declare(topic, ["charge"]);
			const before = await storedUnder(server, new Topic(topic));
			await using _ = await server.faults.overMaxmemory();
			const deploy = instances.open();
			deploy.topic(topic, {
				retention: Retention.untilAcknowledged({ maxAgeMs: DAY_MS }),
			});
			deploy.on({ topic, subscription: "charge" }, new RecordingHandler());

			const refused = await writeRefusal(deploy.declare({ reconcile: true }));

			expect({
				refused,
				stored: await storedUnder(server, new Topic(topic)),
			}).toEqual({
				refused: "memory",
				stored: before,
			});
		});

		it("refuses a redrive with reason memory and leaves the message parked", async () => {
			const topic = `orders.${random.id()}`;
			await new ParkedOrders(instances, server.streams).park(new Topic(topic), [
				"order-1",
			]);
			await using _ = await server.faults.overMaxmemory();
			const operator = instances.open();
			operator.topic(topic);
			operator.on({ topic, subscription: "charge" }, new RecordingHandler());
			await operator.start();

			const refused = await writeRefusal(
				operator.redrive({ topic, subscription: "charge" }, { limit: 10 }),
			);

			const parked = await operator.parked(
				{ topic, subscription: "charge" },
				{ limit: 10 },
			);
			expect({
				refused,
				parked: parked.length,
			}).toEqual({ refused: "memory", parked: 1 });
		});

		it("refuses a retire with reason memory and leaves what the topic holds", async () => {
			const topic = `orders.${random.id()}`;
			await instances.declare(topic, ["charge", "old-charge"]);
			const before = await storedUnder(server, new Topic(topic));
			await using _ = await server.faults.overMaxmemory();
			const deploy = instances.open();
			deploy.topic(topic);

			const refused = await writeRefusal(
				deploy.retire([{ topic, subscription: "old-charge" }]),
			);

			expect({
				refused,
				stored: await storedUnder(server, new Topic(topic)),
			}).toEqual({
				refused: "memory",
				stored: before,
			});
		});

		it("runs an acknowledged trim whose key the server refuses, so it frees memory, reports nothing, and schedules no retry", async () => {
			const topic = uniqueTopic();
			const stream = topicStreamKey(topic);
			await server.streams.append(stream, 1);
			await server.groupOf(chargeOf(topic)).skipToEnd();
			await using connections = new OpenedConnections();
			const control = await connections.open("acktrim-over-maxmemory");
			const { trim, clock, failures } = trims.open({ control, topic, stream });
			await using _memory = await server.faults.overMaxmemory();

			trim.acknowledged();
			await claimAndRunReplied(control);
			const runsAhead = clock.pendingTimers;
			await trim.stop();

			expect({
				length: await server.client.xLen(stream),
				failures,
				runsAhead,
			}).toEqual({ length: 0, failures: [], runsAhead: 0 });
		});

		it("frees in its sweep what every subscription of a topic acknowledged, ahead of the steps the server refuses", async () => {
			const topic = uniqueTopic();
			const stream = topicStreamKey(topic);
			await server.streams.append(stream, 3);
			await server.groupOf(chargeOf(topic)).create("$");
			await server.client.xAdd(sweepIntentKey(topic), "1-0", {
				trimmed: "topic",
			});
			await using sweep = await OpenedSweep.open("sweep-over-maxmemory");

			await using _ = await server.faults.overMaxmemory();
			await rejectionOf(
				sweep.runs.run(topic, {
					strategy: "untilAcknowledged",
					cutoffServerMs: LONG_AGO_MS,
				}),
			);

			expect(await server.client.xLen(stream)).toBe(0);
		});

		it("keeps a delivery past its attempts pending while the server refuses its park, and parks it as delivery-limit once memory falls", async () => {
			const orders = await HeldFirstOrder.start(server, instances);

			await orders.parkOnceMemoryFalls(server.faults);

			const { parkFailedCalls, parkedCalls } = orders.probe;
			const refusals = parkFailedCalls.length;

			expect({
				refused: parkFailedCalls.map(({ msg, error }) => [
					msg.deliveryCount,
					error,
				]),
				parked: parkedCalls.map(({ cause, msg }) => [cause, msg.deliveryCount]),
			}).toEqual({
				refused: Array.from({ length: refusals }, (_, i) => [
					i + 1,
					expect.objectContaining({ message: expect.stringMatching(/^OOM /) }),
				]),
				parked: [["delivery-limit", refusals + 1]],
			});
		});

		it("frees nothing at or after a delivery past its attempts while the server refuses its park", async () => {
			const orders = await HeldFirstOrder.start(server, instances);
			await using sweep = await OpenedSweep.open("sweep-over-maxmemory");
			await using _ = await server.faults.overMaxmemory();
			await orders.declineUntilParkRefused();

			await sweep.runs.run(orders.topic, {
				strategy: "untilAcknowledged",
				cutoffServerMs: LONG_AGO_MS,
			});

			const kept = await server.streams.ids(topicStreamKey(orders.topic));

			expect({ first: kept[0], stored: kept.length }).toEqual({
				first: orders.pendingId,
				stored: 3,
			});
		});

		it("frees a delivery whose park the server refused once it is parked", async () => {
			const orders = await HeldFirstOrder.start(server, instances);
			await using sweep = await OpenedSweep.open("sweep-over-maxmemory");
			await orders.parkOnceMemoryFalls(server.faults);

			await sweep.runs.run(orders.topic, {
				strategy: "untilAcknowledged",
				cutoffServerMs: LONG_AGO_MS,
			});

			expect(await server.client.xLen(topicStreamKey(orders.topic))).toBe(0);
		});

		it("refuses the age trim of a window topic for memory, keeping the server's error, and removes and counts nothing", async () => {
			const topic = uniqueTopic();
			const stream = topicStreamKey(topic);
			await server.streams.storeAt(stream, [1, 2, 3]);
			await server.groupOf(chargeOf(topic)).create();
			await using sweep = await OpenedSweep.open("sweep-over-maxmemory");

			await using _ = await server.faults.overMaxmemory();
			const refusal = await rejectionOf(
				sweep.runs.run(topic, {
					strategy: "window",
					cutoffServerMs: LONG_AGO_MS,
				}),
			);

			expect({
				refusal,
				stored: await server.client.xLen(stream),
				gaps: await sweep.retention.gaps(topic),
				intents: await server.client.xLen(sweepIntentKey(topic)),
			}).toEqual({
				refusal: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "memory",
					cause: errorReply("OOM"),
				}),
				stored: 3,
				gaps: [],
				intents: 0,
			});
		});

		it("trims and counts a window topic it was refused for memory once memory falls", async () => {
			const topic = uniqueTopic();
			const stream = topicStreamKey(topic);
			await server.streams.storeAt(stream, [1, 2, 3]);
			await server.groupOf(chargeOf(topic)).create();
			await using sweep = await OpenedSweep.open("sweep-over-maxmemory");
			await using memory = await server.faults.overMaxmemory();
			await rejectionOf(
				sweep.runs.run(topic, {
					strategy: "window",
					cutoffServerMs: LONG_AGO_MS,
				}),
			);

			await memory.end();
			await sweep.runs.run(topic, {
				strategy: "window",
				cutoffServerMs: LONG_AGO_MS,
			});

			const gaps = await sweep.retention.gaps(topic);
			expect({
				stored: await server.client.xLen(stream),
				neverDelivered: gaps[0]?.totals.neverDelivered,
			}).toEqual({ stored: 0, neverDelivered: { count: 3, bound: "exact" } });
		});

		describe("when the server answers OOM to an emit before the memory guard reads again", () => {
			it.each([
				["a plain emit", false],
				["a deduplicated emit", true],
			])("refuses %s with reason memory", async (_, deduplication) => {
				const topic = `orders.${random.id()}`;
				await instances.declare(topic, []);
				const broker = await brokers.connect({
					instance: createFlumeInstance({ clock: new FakeClock(), random }),
					deduplication,
				});
				await using _memory = await server.faults.overMaxmemory();

				const refused = await rejectionOf(
					broker.publish(
						new Topic(topic),
						new Uint8Array([1]),
						new EventId({ producer: "billing", value: "e-1" }),
					),
				);

				expect(refused).toEqual(
					expect.objectContaining({
						constructor: PublishRefusedError,
						reason: "memory",
					}),
				);
			});
		});
	});
});
