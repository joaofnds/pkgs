import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { EventId, SystemClock, SystemRandom } from "@joaofnds/flume";
import {
	createFlumeInstance,
	DEFAULT_LEASE_MS,
	FakeClock,
} from "@joaofnds/flume/testing";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";
import { REDELIVERY_CHECK_PERIOD_MS } from "../../src/redelivery-check";
import { RedisBroker } from "../../src/redis-broker";
import { topicStreamKey } from "../../src/redis-keys";
import { brokerUrl } from "../broker-url";
import { monitored } from "../monitored-commands";
import { abandonDelivery } from "../support/abandon-delivery";
import { ClaimedDelivery } from "../support/claimed-delivery";
import { connectionsRunning } from "../support/connections-running";
import { deliverOnFreshInstances } from "../support/deliver-on-fresh-instances";
import { DeliveryGate } from "../support/delivery-gate";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { publishEach } from "../support/publish-each";
import { RecordingDeliveries } from "../support/recording-deliveries";

const random = new SystemRandom();
const RETRY_DELAY_MS = 1_000;
const CLAIMED_WITHIN_MS = 2 * REDELIVERY_CHECK_PERIOD_MS;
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
		describe("when a delivery has idled past its lease", () => {
			it("claims it as its next attempt before it reads a new entry", async () => {
				const { topic, broker, sub } = await brokers.declare();
				const group = server.groupOf(sub);
				const id = await abandonDelivery(broker, topic, group);
				await broker.publish(
					topic,
					new Uint8Array([2]),
					new EventId({ producer: "billing", value: "fresh" }),
				);
				const deliveries = new RecordingDeliveries();

				await brokers.consume(broker, sub, deliveries.deliver);
				await deliveries.untilCount(2);

				expect(
					deliveries.messages.map(({ id, deliveryCount }) => ({
						id,
						deliveryCount,
					})),
				).toEqual([
					{ id, deliveryCount: 2 },
					{ id: expect.not.stringMatching(id), deliveryCount: 1 },
				]);
			});

			it("claims every such delivery before it reads a new entry, however few its slots", async () => {
				const { topic, broker, sub } = await brokers.declare({
					instance: createFlumeInstance({ clock: new FakeClock(), random }),
					slots: 1,
				});
				const group = server.groupOf(sub);
				const claimable = [
					await abandonDelivery(broker, topic, group),
					await abandonDelivery(broker, topic, group),
				];
				await publishEach(broker, topic, ["fresh-1", "fresh-2"]);
				const deliveries = new RecordingDeliveries();

				await brokers.consume(broker, sub, deliveries.deliver);
				await deliveries.untilCount(4);

				expect(deliveries.ids.slice(0, 2)).toEqual(claimable);
			});

			it("claims it ahead of a backlog once a second has passed since it last asked", async () => {
				const clock = new FakeClock();
				const { topic, broker, sub } = await brokers.declare({
					instance: createFlumeInstance({ clock, random }),
					slots: 1,
				});
				const group = server.groupOf(sub);
				await publishEach(broker, topic, ["held"]);
				const gate = new DeliveryGate();
				await brokers.consume(broker, sub, gate.deliver);
				await gate.deliveries.untilCount(1);
				const claimable = await abandonDelivery(broker, topic, group);
				await publishEach(broker, topic, ["fresh"]);

				clock.advance(REDELIVERY_CHECK_PERIOD_MS);
				gate.open();
				await gate.deliveries.untilCount(3);

				expect(gate.deliveries.ids[1]).toBe(claimable);
			});

			it("claims what it handed back within a second or so of the delay it asked for, though its topic holds no new entry", async () => {
				const { topic, broker, sub } = await brokers.declare();
				await publishEach(broker, topic, ["failing"]);
				const deliveries = new RecordingDeliveries();
				await brokers.consume(broker, sub, deliveries.deliver);
				await deliveries.untilCount(1);

				await deliveries.messages[0].nack(RETRY_DELAY_MS);
				await deliveries.untilCount(2, RETRY_DELAY_MS + CLAIMED_WITHIN_MS);

				expect(
					deliveries.messages.map(({ deliveryCount }) => deliveryCount),
				).toEqual([1, 2]);
			});

			it("lists only entries idle past the lease, no more than its free slots", async () => {
				const { topic, broker, sub } = await brokers.declare({ slots: 1 });
				const group = server.groupOf(sub);
				await abandonDelivery(broker, topic, group);
				await abandonDelivery(broker, topic, group);
				const deliveries = new RecordingDeliveries();

				const commands = await monitored(server.client, async () => {
					await brokers.consume(broker, sub, deliveries.deliver);
					await pollUntil(
						"a claimed entry is delivered",
						() => deliveries.messages.length > 0,
						10_000,
						systemClock,
					);
				});

				expect(
					commands.find(
						({ args }) =>
							args[0] === "XPENDING" && args[1] === topicStreamKey(topic),
					)?.args,
				).toEqual([
					"XPENDING",
					topicStreamKey(topic),
					"shipping:label",
					"IDLE",
					String(DEFAULT_LEASE_MS),
					"-",
					"+",
					"1",
				]);
			});

			it("claims on the reading connection and acknowledges on the control connection", async () => {
				const instance = createFlumeInstance({ clock: systemClock, random });
				const { topic, broker, sub } = await brokers.declare({ instance });
				const group = server.groupOf(sub);
				await abandonDelivery(broker, topic, group);
				const acknowledged = Promise.withResolvers<void>();

				const commands = await monitored(server.client, async () => {
					await brokers.consume(broker, sub, async (msg) => {
						await msg.ack();
						acknowledged.resolve();
					});
					await acknowledged.promise;
				});

				const reader = `flume:${instance.id}:read:${topic.name}:shipping:label`;

				expect({
					listings: connectionsRunning(commands, "XPENDING"),
					claims: connectionsRunning(commands, "XCLAIM"),
					acknowledgements: connectionsRunning(commands, "XACK"),
				}).toEqual({
					listings: [reader],
					claims: [reader],
					acknowledgements: [`flume:${instance.id}:control`],
				});
			});

			it("drops a trimmed entry from the pending list without delivering it", async () => {
				const { topic, broker, sub } = await brokers.declare();
				const group = server.groupOf(sub);
				const id = await abandonDelivery(broker, topic, group);
				await server.client.xDel(topicStreamKey(topic), id);
				const deliveries = new RecordingDeliveries();

				await brokers.consume(broker, sub, deliveries.deliver);
				await pollUntil(
					"the pending list empties",
					async () => (await group.pendingCount()) === 0,
					10_000,
					systemClock,
				);

				expect(deliveries.messages).toEqual([]);
			});

			it("keeps one consumer in its group across ten instance restarts", async () => {
				const { topic, sub } = await brokers.declare();

				await deliverOnFreshInstances(brokers, sub, 10);

				const members = await server.client.xInfoConsumers(
					topicStreamKey(topic),
					"shipping:label",
				);

				expect(members.map(({ name }) => name)).toEqual(["competing"]);
			});

			describe("when another instance may hold it", () => {
				const OTHER_CLAIM_IDLE_MS = 1_000;

				it("finds a delivery it alone claimed held", async () => {
					const delivery = await ClaimedDelivery.start({ server, brokers });
					const msg = await delivery.first();

					const holds = [await msg.extend(), await msg.nack()];

					expect(holds).toEqual(["held", "held"]);
				});

				it("finds a delivery another instance claimed fenced", async () => {
					const delivery = await ClaimedDelivery.start({ server, brokers });
					const msg = await delivery.first();
					await delivery.group.claim(delivery.id, {
						idleMs: OTHER_CLAIM_IDLE_MS,
					});

					const holds = [await msg.extend(), await msg.nack()];

					expect(holds).toEqual(["fenced", "fenced"]);
				});

				it("leaves the claim another instance made in place", async () => {
					const delivery = await ClaimedDelivery.start({ server, brokers });
					const msg = await delivery.first();
					await delivery.group.claim(delivery.id, {
						idleMs: OTHER_CLAIM_IDLE_MS,
					});

					await msg.extend();
					await msg.nack();

					const [entry] = await delivery.group.pendingEntries(delivery.id);
					const idle = entry.millisecondsSinceLastDelivery;

					expect(idle).toBeGreaterThanOrEqual(OTHER_CLAIM_IDLE_MS);
					expect(idle).toBeLessThan(DEFAULT_LEASE_MS);
				});

				it("finds a delivery fenced once its entry left the pending list", async () => {
					const delivery = await ClaimedDelivery.start({ server, brokers });
					const msg = await delivery.first();
					await delivery.group.acknowledge(delivery.id);

					const hold = await msg.extend();

					expect(hold).toBe("fenced");
				});

				it("finds a delivery fenced once its entry left the stream", async () => {
					const delivery = await ClaimedDelivery.start({ server, brokers });
					const msg = await delivery.first();
					await server.client.xDel(topicStreamKey(msg.topic), delivery.id);

					const hold = await msg.extend();

					expect(hold).toBe("fenced");
				});

				it("counts the claims other instances made after it listed the entry, and finds its own held", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const claiming = proxy.stallOn("XCLAIM");
					const delivery = await ClaimedDelivery.start(
						{ server, brokers },
						proxy,
					);
					await claiming;
					await delivery.group.claim(delivery.id, {
						idleMs: OTHER_CLAIM_IDLE_MS,
					});
					await delivery.group.leaveIdle(delivery.id);

					proxy.resume();
					const msg = await delivery.first();

					expect({
						deliveryCount: msg.deliveryCount,
						hold: await msg.extend(),
					}).toEqual({ deliveryCount: 3, hold: "held" });
				});

				it("delivers again what a stale hand-back released", async () => {
					const delivery = await ClaimedDelivery.start({ server, brokers });
					await delivery.first();

					await delivery.group.leaveIdle(delivery.id);
					await delivery.untilDelivered(2);

					expect(delivery.deliveryCounts).toEqual([2, 3]);
				});

				it("finds a delivery a stale hand-back gave to its next holder fenced", async () => {
					const delivery = await ClaimedDelivery.start({ server, brokers });
					const first = await delivery.first();
					await delivery.group.leaveIdle(delivery.id);
					await delivery.untilDelivered(2);

					const hold = await first.extend();

					expect(hold).toBe("fenced");
				});
			});

			describe("when its topic holds no new entry", () => {
				it("claims it within a second or so", async () => {
					const { topic, broker, sub } = await brokers.declare({ slots: 1 });
					const group = server.groupOf(sub);
					await publishEach(broker, topic, ["held"]);
					const gate = new DeliveryGate();
					await brokers.consume(broker, sub, gate.deliver);
					await gate.deliveries.untilCount(1);
					const claimable = await abandonDelivery(broker, topic, group);

					gate.open();
					await gate.deliveries.untilCount(2, CLAIMED_WITHIN_MS);

					expect(gate.deliveries.ids[1]).toBe(claimable);
				});
			});
		});
	});
});
