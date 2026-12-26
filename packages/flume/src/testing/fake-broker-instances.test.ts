import { beforeEach, describe, expect, it } from "bun:test";

import { Declarer } from "../application/declarer";
import { DEFAULT_LEASE_MS } from "../domain/subscription";
import { DeliveryMode, Topic, TopologyLostError } from "../index";
import { CountedSlots } from "../mechanism/counted-slots";
import { anError } from "../test-support/an-error";
import { connectedBroker } from "../test-support/connected-broker";
import { consumeDeclared } from "../test-support/consume-declared";
import { heldOrdersDelivery } from "../test-support/held-orders-delivery";
import { holds } from "../test-support/holds";
import { neverReturns } from "../test-support/never-returns";
import { observedPositions } from "../test-support/observed-positions";
import { ordersOwnedBy } from "../test-support/orders-owned-by";
import { ordersSubscription } from "../test-support/orders-subscription";
import { publishOrders } from "../test-support/publish-orders";
import { RecordingMember } from "../test-support/recording-member";
import { rejectionOf } from "../test-support/rejection-of";
import { consume } from "./consume";
import { consumerTerms } from "./consumer-terms";
import { FakeBroker } from "./fake-broker";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
import { FakeClock } from "./fake-clock";
import { FakeRandom } from "./fake-random";
import { FakeServer } from "./fake-server";

const INSTANCE = "0000000000000001";
const SECOND_INSTANCE = "0000000000000002";
const orders = new Topic("orders");

describe(FakeBroker, () => {
	let clock: FakeClock;
	let server: FakeServer;
	let broker: FakeBroker;

	beforeEach(async () => {
		clock = new FakeClock();
		server = new FakeServer();
		server.state.createTopic(orders);
		broker = await connectedBroker(server, { clock });
	});

	describe("when connected for an instance", () => {
		it("delivers a broadcast message with the instance id", async () => {
			const fanout = ordersSubscription("evict", {
				delivery: DeliveryMode.Broadcast,
			});
			const member = await RecordingMember.join(broker, fanout, holds);

			await broker.deliverFresh(fanout, { id: "1", body: new Uint8Array() });

			expect(member.seen[0].instanceId).toBe(INSTANCE);
		});
	});

	describe("when two instances share a server", () => {
		let second: FakeBroker;

		beforeEach(async () => {
			second = await connectedBroker(server, {
				clock,
				id: SECOND_INSTANCE,
			});
		});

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
			expect(server.broker(SECOND_INSTANCE)).toBe(second);
		});

		it("refuses a second broker for an instance it already serves", () => {
			expect(() =>
				server.connect({
					id: INSTANCE,
					clock,
					random: new FakeRandom(),
				}),
			).toThrow(
				anError(FakeBrokerMisuseError, {
					misuse: "instance-connected",
					subject: INSTANCE,
				}),
			);
		});

		it("refuses to find a broker for an instance it never served", () => {
			expect(() => server.broker("0000000000000003")).toThrow(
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
			const atFirst = await RecordingMember.join(broker, competing);
			const atSecond = await RecordingMember.join(second, competing);

			await publishOrders(broker, 1);
			await publishOrders(second, 2);
			await Promise.all([broker.idle(), second.idle()]);

			expect([...atFirst.bodies(), ...atSecond.bodies()].sort()).toEqual([
				1, 2,
			]);
		});

		it("delivers every message of a broadcast subscription to each instance under its id", async () => {
			const broadcast = ordersSubscription("charge", {
				delivery: DeliveryMode.Broadcast,
			});
			const atFirst = await RecordingMember.join(broker, broadcast);
			const atSecond = await RecordingMember.join(second, broadcast);

			await publishOrders(broker, 1);
			await Promise.all([broker.idle(), second.idle()]);

			expect(
				[...atFirst.seen, ...atSecond.seen].map((msg) => [
					msg.body[0],
					msg.instanceId,
				]),
			).toEqual([
				[1, INSTANCE],
				[1, SECOND_INSTANCE],
			]);
		});

		it("starts a restarted broadcast consumer at new messages", async () => {
			const broadcast = ordersSubscription("charge", {
				delivery: DeliveryMode.Broadcast,
			});
			const first = await consumeDeclared(broker, broadcast, (msg) =>
				msg.ack(),
			);
			await first.stop();
			await publishOrders(broker, 1);

			const restarted = await RecordingMember.join(broker, broadcast);
			await publishOrders(broker, 2);
			await broker.idle();

			expect(restarted.bodies()).toEqual([2]);
		});

		it("drops a stopped broadcast consumer's unsettled delivery", async () => {
			const broadcast = ordersSubscription("charge", {
				delivery: DeliveryMode.Broadcast,
			});
			const first = await consumeDeclared(broker, broadcast, async () => {});
			await publishOrders(broker, 1);
			await first.stop();

			const restarted = await RecordingMember.join(broker, broadcast);
			clock.advance(DEFAULT_LEASE_MS);
			await broker.idle();

			expect(restarted.seen).toEqual([]);
		});

		it("reads a broadcast position deleted for its instance as absent", async () => {
			const broadcast = ordersSubscription("refresh-cache", {
				delivery: DeliveryMode.Broadcast,
			});
			await broker.topology.createPosition(broadcast, "new");

			await second.retention.deleteInstancePosition({
				subscription: broadcast,
				instanceId: INSTANCE,
			});

			expect(await broker.topology.inspectPosition(broadcast)).toEqual({
				kind: "absent",
				lost: ["messages"],
			});
		});

		it("records what either instance publishes", async () => {
			await publishOrders(second, 1);

			expect(broker.publishedTo(orders).map((m) => m.body)).toEqual([
				Uint8Array.of(1),
			]);
		});

		describe("when an instance's connection is dropped", () => {
			it("hands the messages of a competing subscription to the instance still connected", async () => {
				const charge = ordersSubscription("charge");
				const atFirst = await RecordingMember.join(broker, charge);
				const atSecond = await RecordingMember.join(second, charge);
				broker.dropConnection();

				await publishOrders(second, 1);
				await publishOrders(second, 2);
				await Promise.all([broker.idle(), second.idle()]);

				expect(atFirst.seen).toEqual([]);
				expect(atSecond.bodies()).toEqual([1, 2]);
			});

			it("keeps a broadcast message for the instance until its connection is restored", async () => {
				const atFirst = await RecordingMember.join(
					broker,
					ordersSubscription("charge", { delivery: DeliveryMode.Broadcast }),
				);
				const restore = broker.dropConnection();
				await publishOrders(second, 1);
				await broker.idle();
				const whileDropped = atFirst.seen.length;

				restore();
				await broker.idle();

				expect(whileDropped).toBe(0);
				expect(atFirst.attempts()).toEqual([[1, 1]]);
			});

			it("keeps the broadcast position of a consumer stopped since, and fails the stop", async () => {
				const cache = ordersSubscription("cache", {
					delivery: DeliveryMode.Broadcast,
				});
				const consumer = await consumeDeclared(broker, cache, async () => {});
				broker.dropConnection();

				const rejection = await rejectionOf(consumer.stop());

				expect([
					rejection,
					second.server.instancePositions(orders, 0),
				]).toMatchObject([
					expect.any(Error),
					[{ subscription: { name: "cache" } }],
				]);
			});

			it("hands a consumer started since nothing until the connection is restored", async () => {
				const charge = ordersSubscription("charge");
				const delivered: number[] = [];
				await broker.topology.createPosition(charge, "new");
				const restore = broker.dropConnection();
				await consume(broker, charge, async (msg) => {
					delivered.push(msg.body[0]);
					await msg.ack();
				});
				await publishOrders(second, 1);
				await broker.idle();
				const whileDropped = Array.from(delivered);

				restore();
				await broker.idle();

				expect([whileDropped, delivered]).toEqual([[], [1]]);
			});

			it("ends its consumer of a deleted position as lost only once the connection is restored", async () => {
				const charge = ordersSubscription("charge");
				const consuming = await consumeDeclared(broker, charge, async () => {});
				const restore = broker.dropConnection();
				second.server.deletePosition(charge);
				const whileDropped = consuming.lifetime.state;

				restore();

				expect([whileDropped, consuming.lifetime.state]).toEqual([
					{ status: "running" },
					{
						status: "terminal",
						reason: "lost",
						cause: expect.any(TopologyLostError),
					},
				]);
			});
		});

		describe("when counting the deliveries the server holds pending", () => {
			const competing = ordersSubscription("charge", { slots: 1 });
			const broadcast = ordersSubscription("refresh-cache", {
				delivery: DeliveryMode.Broadcast,
			});

			it("counts what a subscription was delivered and not what waits for a slot", async () => {
				await RecordingMember.join(broker, competing, neverReturns);

				await publishOrders(broker, 1);
				await publishOrders(broker, 2);

				expect(server.state.pendingDeliveries(competing)).toBe(1);
			});

			it("stops counting an acknowledged delivery", async () => {
				const held = await RecordingMember.join(
					broker,
					competing,
					neverReturns,
				);
				await publishOrders(broker, 1);

				await held.seen[0].ack();

				expect(server.state.pendingDeliveries(competing)).toBe(0);
			});

			it("counts a delivery handed back that waits to come again", async () => {
				const held = await RecordingMember.join(
					broker,
					competing,
					neverReturns,
				);
				await publishOrders(broker, 1);

				await held.seen[0].nack(1_000);

				expect(server.state.pendingDeliveries(competing)).toBe(1);
			});

			it("counts each instance's broadcast deliveries apart", async () => {
				await RecordingMember.join(broker, broadcast, neverReturns);
				await RecordingMember.join(second, broadcast);

				await publishOrders(broker, 1);
				await second.idle();

				expect([
					server.state.pendingDeliveries(broadcast, INSTANCE),
					server.state.pendingDeliveries(broadcast, SECOND_INSTANCE),
				]).toEqual([1, 0]);
			});

			describe("when it holds no such position", () => {
				it("refuses to count, naming the subscription", () => {
					expect(() =>
						server.state.pendingDeliveries(broadcast, INSTANCE),
					).toThrow(
						anError(FakeBrokerMisuseError, {
							misuse: "unknown-position",
							subject: '["orders","billing","refresh-cache"]',
						}),
					);
				});
			});
		});

		describe("when observing the broadcast positions of a topic", () => {
			const broadcast = ordersSubscription("refresh-cache", {
				delivery: DeliveryMode.Broadcast,
				slots: 1,
			});

			it("shows a position whose deliveries fill its slots idle since its last delivery", async () => {
				await consumeDeclared(broker, broadcast, neverReturns);
				clock.advance(3_000);
				await publishOrders(broker, 1);

				clock.advance(7_000);

				expect(await observedPositions(broker, orders)).toEqual([
					[broadcast.key(), INSTANCE, { kind: "idle", idleMs: 7_000 }],
				]);
			});

			it("shows a position that never had a free slot idle since its consumer joined", async () => {
				const slots = new CountedSlots(1);
				slots.run(heldOrdersDelivery(), neverReturns);
				await consumeDeclared(
					broker,
					broadcast,
					holds,
					consumerTerms(broadcast, { slots }),
				);

				clock.advance(7_000);

				expect(await observedPositions(broker, orders)).toEqual([
					[broadcast.key(), INSTANCE, { kind: "idle", idleMs: 7_000 }],
				]);
			});

			it("shows a position with a free slot as reading", async () => {
				await RecordingMember.join(broker, broadcast);
				await publishOrders(broker, 1);
				await broker.idle();

				clock.advance(7_000);

				expect(await observedPositions(broker, orders)).toEqual([
					[broadcast.key(), INSTANCE, { kind: "idle", idleMs: 0 }],
				]);
			});

			it("counts a position's idle time from the last extension of a delivery it holds", async () => {
				const held = await RecordingMember.join(
					broker,
					broadcast,
					neverReturns,
				);
				await publishOrders(broker, 1);
				clock.advance(3_000);

				await held.seen[0].extend();
				clock.advance(2_000);

				expect(await observedPositions(second, orders)).toEqual([
					[broadcast.key(), INSTANCE, { kind: "idle", idleMs: 2_000 }],
				]);
			});

			it("counts the idle time of a position whose deliveries fill its slots from its last delivery, though its connection is dropped since", async () => {
				await consumeDeclared(broker, broadcast, neverReturns);
				await publishOrders(broker, 1);
				clock.advance(3_000);

				broker.dropConnection();
				clock.advance(2_000);

				expect(await observedPositions(second, orders)).toEqual([
					[broadcast.key(), INSTANCE, { kind: "idle", idleMs: 5_000 }],
				]);
			});

			it("shows a position with a free slot as reading once its connection is restored", async () => {
				await RecordingMember.join(broker, broadcast);
				const restore = broker.dropConnection();
				clock.advance(2_000);

				restore();

				expect(await observedPositions(second, orders)).toEqual([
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
				const restore = second.dropConnection();
				restore();

				const next = await second.retention.observePositions(orders);

				expect(next.connection).not.toBe(first.connection);
			});

			it("counts idle time on the server's clock, whatever each instance's own reads", async () => {
				const ahead = new FakeClock();
				ahead.advance(1_000);
				const third = await connectedBroker(server, {
					clock: ahead,
					id: "0000000000000003",
				});
				await consumeDeclared(third, broadcast, neverReturns);
				await publishOrders(broker, 1);

				clock.advance(5_000);

				expect(await observedPositions(broker, orders)).toEqual([
					[
						broadcast.key(),
						"0000000000000003",
						{ kind: "idle", idleMs: 5_000 },
					],
				]);
			});

			it("shows no competing position", async () => {
				await RecordingMember.join(broker, ordersSubscription("charge"));

				expect(await observedPositions(second, orders)).toEqual([]);
			});

			it("ends only the consumer of the instance whose position it deletes as lost", async () => {
				const first = await consumeDeclared(broker, broadcast, async () => {});
				const kept = await consumeDeclared(second, broadcast, async () => {});

				await second.retention.deleteInstancePosition({
					subscription: broadcast,
					instanceId: INSTANCE,
				});

				expect({
					deleted: first.lifetime.state,
					kept: kept.lifetime.state,
					positions: await observedPositions(second, orders),
				}).toEqual({
					deleted: {
						status: "terminal",
						reason: "lost",
						cause: expect.any(TopologyLostError),
					},
					kept: { status: "running" },
					positions: [
						[broadcast.key(), SECOND_INSTANCE, { kind: "idle", idleMs: 0 }],
					],
				});
			});

			it("remembers an instance's position as removed once deleted, though the instance creates it again", async () => {
				await consumeDeclared(broker, broadcast, async () => {});
				await second.retention.deleteInstancePosition({
					subscription: broadcast,
					instanceId: INSTANCE,
				});

				await consumeDeclared(broker, broadcast, async () => {});

				expect(
					broker.server.instancePositionRemoved({
						subscription: broadcast,
						instanceId: INSTANCE,
					}),
				).toBe(true);
			});

			it("shows a position no one deleted as not removed", async () => {
				await consumeDeclared(broker, broadcast, async () => {});

				expect(
					broker.server.instancePositionRemoved({
						subscription: broadcast,
						instanceId: INSTANCE,
					}),
				).toBe(false);
			});

			it("shows each instance's position as removed once flume deletes the subscription's position", async () => {
				await consumeDeclared(broker, broadcast, async () => {});
				await consumeDeclared(second, broadcast, async () => {});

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

			describe("when its connection is dropped", () => {
				it("counts the idle time of a position with a free slot from", async () => {
					await RecordingMember.join(broker, broadcast);
					clock.advance(3_000);

					broker.dropConnection();
					clock.advance(2_000);

					expect(await observedPositions(second, orders)).toEqual([
						[broadcast.key(), INSTANCE, { kind: "idle", idleMs: 2_000 }],
					]);
				});
			});
		});

		describe("when only the other instance created its broadcast position", () => {
			const broadcast = ordersSubscription("refresh-cache", {
				delivery: DeliveryMode.Broadcast,
			});

			beforeEach(() => broker.topology.createPosition(broadcast, "new"));

			it("reads its own position as absent", async () => {
				expect(await second.topology.inspectPosition(broadcast)).toEqual({
					kind: "absent",
					lost: ["messages"],
				});
			});

			it("reads its own position as present once it creates it", async () => {
				await second.topology.createPosition(broadcast, "new");

				expect(await second.topology.inspectPosition(broadcast)).toEqual({
					kind: "present",
					settings: [],
				});
			});
		});
	});
});
