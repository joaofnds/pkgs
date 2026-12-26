import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runInNewContext } from "node:vm";

import { DeliveryMode, Event, EventId, Flume, Topic } from "../index";
import { chargeEntry } from "../test-support/charge-entry";
import { Deployment } from "../test-support/deployment";
import { entryState } from "../test-support/entry-state";
import { jsonBytes } from "../test-support/json-bytes";
import { parkedSummary } from "../test-support/parked-summary";
import { passRetryDelays } from "../test-support/pass-retry-delays";
import { PlacedOrder, placedOrders } from "../test-support/placed-orders";
import { subscribeToOrders } from "../test-support/subscribe-to-orders";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";

describe(Flume, () => {
	const startedAt = new Date("2026-06-18T12:00:00.000Z");
	const target = { topic: placedOrders, subscription: "charge" };
	const order: PlacedOrder = { orderId: "ord_1", placedAt: startedAt };
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;
	let probe: FakeProbe;
	let flume: Flume;
	let charge: RecordingHandler;
	let deployment: Deployment;

	beforeEach(() => {
		server = new FakeServer();
		clock = new FakeClock(startedAt);
		deployment = new Deployment(server, clock);
		probe = new FakeProbe();
		flume = deployment.instance({ probe });
		broker = server.broker(flume.instanceId);
		charge = new RecordingHandler();
	});

	afterEach(() => deployment.stop());

	describe("on a typed topic", () => {
		beforeEach(async () => {
			flume.topic(placedOrders);
			flume.on(target, charge);
			await flume.start();
		});

		it("hands the handler the payload the topic's parse returns", async () => {
			await flume.emit(placedOrders, order, { id: "order-1" });
			await broker.idle();

			expect(charge.events).toEqual([
				new Event({
					topic: new Topic("orders"),
					payload: order,
					id: new EventId({ producer: "billing", value: "order-1" }),
					deliveryCount: 1,
					dispatchedAt: startedAt,
				}),
			]);
		});

		it("takes a payload that is encoded already", async () => {
			await flume.emitEncoded(placedOrders, jsonBytes(order));
			await broker.idle();

			expect(charge.payloads).toEqual([order]);
		});

		it("runs a handler that failed again", async () => {
			const recover = charge.fail();
			await flume.emit(placedOrders, order);
			await broker.idle();

			recover();
			await passRetryDelays(clock, broker);

			expect(charge.events.map((event) => event.deliveryCount)).toEqual([1, 2]);
		});

		describe("when parse refuses a payload", () => {
			beforeEach(async () => {
				await flume.emit("orders", { orderId: 1 }, { id: "order-1" });
				await broker.idle();
			});

			it("parks the event at once", async () => {
				const listed = await flume.parked(target, { limit: 100 });

				expect(parkedSummary(listed)).toEqual([
					["order-1", "permanent-failure", 1, startedAt],
				]);
			});

			it("keeps it from the handler", () => {
				expect(charge.events).toEqual([]);
			});

			it("reports what parse threw, before any handler run", () => {
				expect(probe.failedCalls).toMatchObject([
					{
						msg: { stage: "parse", handlerInvoked: false },
						error: { name: "TypeError" },
					},
				]);
			});

			it("hands it over on a redrive once a parse accepts it", async () => {
				await flume.stop();
				const lenient = {
					name: "orders",
					parse: (payload: unknown) => JSON.stringify(payload),
				};
				const accepted = new RecordingHandler();
				const upgraded = await deployment.started((instance) =>
					instance.on({ ...target, topic: lenient }, accepted),
				);

				await upgraded.redrive(target, { limit: 100 });
				await server.broker(upgraded.instanceId).idle();

				expect(accepted.payloads).toEqual(['{"orderId":1}']);
			});
		});
	});

	describe("when parse is async", () => {
		it.each([
			["resolves", async () => order],
			["rejects", () => Promise.reject(new Error("refused later"))],
			[
				"rejects a promise of another realm",
				() => runInNewContext("Promise.reject(new Error())"),
			],
		])(
			"parks an event whose parse %s, before any handler run",
			async (_, parse) => {
				const asyncTarget = { ...target, topic: { name: "orders", parse } };
				flume.topic("orders");
				flume.on(asyncTarget, charge);
				await flume.start();

				await flume.emit("orders", order, { id: "order-1" });
				await broker.idle();

				const listed = await flume.parked(target, { limit: 100 });
				expect({
					parked: parkedSummary(listed),
					handled: charge.events,
				}).toEqual({
					parked: [["order-1", "permanent-failure", 1, startedAt]],
					handled: [],
				});
			},
		);
	});

	describe("on a broadcast subscription", () => {
		it("drops an event that parse refuses, before any handler run", async () => {
			flume.topic(placedOrders);
			flume.on(target, charge, { delivery: DeliveryMode.Broadcast });
			await flume.start();

			await flume.emit("orders", { orderId: 1 });
			await broker.idle();

			expect({
				dropped: probe.droppedCalls,
				handled: charge.events,
			}).toMatchObject({
				dropped: [{ cause: "permanent-failure" }],
				handled: [],
			});
		});
	});

	describe("in a deploy step", () => {
		beforeEach(async () => {
			await deployment.declared((owner) => {
				owner.topic(placedOrders);
				subscribeToOrders(owner, "charge");
			});
		});

		it("retires what a typed topic names", async () => {
			await flume.retire([target, { topic: placedOrders }]);

			expect([
				entryState(chargeEntry(server)),
				entryState(server.state.topicEntry("orders")),
			]).toEqual(["retired", "retired"]);
		});

		it("recreates what a typed topic names", async () => {
			await flume.retire([target]);
			const recreating = deployment.instance();
			recreating.on(target, charge);

			await recreating.declare({ recreate: [target] });

			expect(entryState(chargeEntry(server))).toBe("active");
		});
	});
});
