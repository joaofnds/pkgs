import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Bytes, EventId, SystemClock, SystemRandom } from "@joaofnds/flume";
import { DEFAULT_LEASE_MS } from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";
import { RedisBroker } from "../../src/redis-broker";
import {
	parkingStreamKey,
	redriveStreamKey,
	topicStreamKey,
} from "../../src/redis-keys";
import { monitored } from "../monitored-commands";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { RecordingDeliveries } from "../support/recording-deliveries";

const random = new SystemRandom();
const unbounded = new AbortController().signal;
const systemClock = new SystemClock();

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers({ clock: systemClock, random });

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterEach(() => brokers.close());

	afterAll(() => server.disconnect());

	describe("consume", () => {
		describe("when its redrive stream holds an entry", () => {
			const REDRIVEN = new Uint8Array([9]);

			it("delivers it as a first attempt and acknowledges it on the redrive stream", async () => {
				const { broker, sub } = await brokers.declare();
				const id = await server.parking.putOnRedrive(sub, REDRIVEN);
				const msg = await brokers.firstDelivery(broker, sub);
				const pendingBefore = await server.redriveGroupOf(sub).pendingCount();

				await msg.ack();

				expect({
					id: msg.id,
					deliveryCount: msg.deliveryCount,
					body: msg.body,
					pending: [
						pendingBefore,
						await server.redriveGroupOf(sub).pendingCount(),
					],
				}).toEqual({
					id,
					deliveryCount: 1,
					body: REDRIVEN,
					pending: [1, 0],
				});
			});

			it("removes it from the redrive stream once acknowledged", async () => {
				const { broker, sub } = await brokers.declare();
				await server.parking.putOnRedrive(sub, REDRIVEN);
				const msg = await brokers.firstDelivery(broker, sub);

				await msg.ack();

				await server.streams.untilEmpty(redriveStreamKey(sub));
			});

			it("delivers it before an entry the topic stream holds", async () => {
				const { topic, broker, sub } = await brokers.declare({ slots: 1 });
				await server.parking.putOnRedrive(sub, REDRIVEN);
				await broker.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				);
				const delivered: Bytes[] = [];

				await brokers.consume(broker, sub, async (msg) => {
					delivered.push(msg.body);
					await msg.ack();
				});
				await pollUntil(
					"both entries are delivered",
					() => delivered.length === 2,
					10_000,
					systemClock,
				);

				expect(delivered).toEqual([REDRIVEN, new Uint8Array([1])]);
			});

			it("reads it without blocking, then blocks on the topic stream for the slots left", async () => {
				const { topic, broker, sub } = await brokers.declare({ slots: 4 });
				await server.parking.putOnRedrive(sub, REDRIVEN);
				const delivered = Promise.withResolvers<void>();

				const commands = await monitored(server.client, async () => {
					await brokers.consume(broker, sub, async () => delivered.resolve());
					await delivered.promise;
					await pollUntil(
						"the topic read blocks",
						async () =>
							(await server.client.clientList()).some(
								({ name, flags }) =>
									name.includes(`:read:${topic.name}:`) && flags.includes("b"),
							),
						10_000,
						systemClock,
					);
				});

				expect(
					commands
						.filter(({ args }) => args[0] === "XREADGROUP")
						.slice(0, 2)
						.map(({ args }) => args),
				).toEqual([
					[
						"XREADGROUP",
						"GROUP",
						"shipping:label",
						"competing",
						"COUNT",
						"4",
						"STREAMS",
						redriveStreamKey(sub),
						">",
					],
					[
						"XREADGROUP",
						"GROUP",
						"shipping:label",
						"competing",
						"COUNT",
						"3",
						"BLOCK",
						expect.stringMatching(/^\d+$/),
						"STREAMS",
						topicStreamKey(topic),
						">",
					],
				]);
			});

			it("claims it as its next attempt once it idled past its lease", async () => {
				const { broker, sub } = await brokers.declare();
				const id = await server.parking.putOnRedrive(sub, REDRIVEN);
				await server.redriveGroupOf(sub).readAndLeaveIdle();

				const msg = await brokers.firstDelivery(broker, sub);

				expect([msg.id, msg.deliveryCount]).toEqual([id, 2]);
			});

			it("claims it before an entry idle on the topic stream", async () => {
				const { topic, broker, sub } = await brokers.declare({ slots: 1 });
				await server.parking.putOnRedrive(sub, REDRIVEN);
				await broker.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				);
				await server.redriveGroupOf(sub).readAndLeaveIdle();
				await server.groupOf(sub).readAndLeaveIdle();

				const msg = await brokers.firstDelivery(broker, sub);

				expect(msg.body).toEqual(REDRIVEN);
			});

			it("hands it back on the redrive stream with its count kept", async () => {
				const { broker, sub } = await brokers.declare();
				const id = await server.parking.putOnRedrive(sub, REDRIVEN);
				const deliveries = new RecordingDeliveries();
				const consumer = await brokers.consume(broker, sub, deliveries.deliver);
				await deliveries.untilCount(1);
				await consumer.stop();

				await deliveries.messages[0].nack();

				const [entry] = await server.redriveGroupOf(sub).pendingEntries(id);

				expect(entry.deliveriesCounter).toBe(1);
				expect(entry.millisecondsSinceLastDelivery).toBeGreaterThanOrEqual(
					DEFAULT_LEASE_MS,
				);
			});

			it("parks it in the subscription's parking stream and acknowledges it on the redrive stream, together", async () => {
				const { broker, sub } = await brokers.declare();
				await server.parking.putOnRedrive(sub, REDRIVEN);
				const msg = await brokers.firstDelivery(broker, sub);

				const hold = await msg.park(new Uint8Array([7]), unbounded);

				expect({
					hold,
					parked: await server.client.xLen(parkingStreamKey(sub)),
					pending: await server.redriveGroupOf(sub).pendingCount(),
				}).toEqual({ hold: "held", parked: 1, pending: 0 });
			});
		});
	});
});
