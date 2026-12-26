import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

import { Bytes, EventId, SystemClock, SystemRandom } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { DEFAULT_LEASE_MS } from "@joaofnds/flume/adapter/testing";

import { RedisBroker } from "../../src/redis-broker";
import { parkingStreamKey, redriveStreamKey } from "../../src/redis-keys";
import { DeliveryGate } from "../support/delivery-gate";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { publishEach } from "../support/publish-each";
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

				expect(await server.redriveGroupOf(sub).pendingCount()).toBe(0);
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

			it("fills only the slots it leaves free from the topic stream", async () => {
				const { topic, broker, sub } = await brokers.declare({ slots: 4 });
				await server.parking.putOnRedrive(sub, REDRIVEN);
				await publishEach(broker, topic, ["e-1", "e-2", "e-3", "e-4"]);
				using gate = new DeliveryGate();

				await brokers.consume(broker, sub, gate.deliver);
				await gate.deliveries.untilCount(4);

				expect({
					redriven: await server.redriveGroupOf(sub).pendingCount(),
					fromTheTopic: await server.groupOf(sub).pendingCount(),
				}).toEqual({ redriven: 1, fromTheTopic: 3 });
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

				await deliveries.messages[0].nack(0);

				const entry = await server.redriveGroupOf(sub).pendingEntry(id);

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
