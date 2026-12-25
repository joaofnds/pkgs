import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	Flume,
	Topic,
	TopologyLostError,
	TopologyWriteRefusedError,
} from "../index";
import { MAX_RECONNECT_DELAY_MS } from "../mechanism/reconnect-delay";
import { Deployment } from "../test-support/deployment";
import { elapse } from "../test-support/elapse";
import { nextTurn } from "../test-support/next-turn";
import { observedFailure } from "../test-support/observed-failure";
import { ordersSubscription } from "../test-support/orders-subscription";
import { registerCharge } from "../test-support/register-charge";
import { retireSubscription } from "../test-support/retire-subscription";
import { retireTopic } from "../test-support/retire-topic";
import { subscribeToOrders } from "../test-support/subscribe-to-orders";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { DECLARATION_REREAD_PERIOD_MS } from "./declaration-reread-period";

describe(Flume, () => {
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;
	let probe: FakeProbe;
	let flume: Flume;
	let deployment: Deployment;

	beforeEach(() => {
		server = new FakeServer();
		clock = new FakeClock();
		deployment = new Deployment(server, clock);
		probe = new FakeProbe();
		flume = deployment.instance({
			probe,
		});
		broker = server.broker(flume.instanceId);
	});

	afterEach(() => deployment.stop());

	describe("while running", () => {
		it("shows the memory use the broker last read in its status", async () => {
			broker.reportMemory({ usedBytes: 250, maxBytes: 1_000 });

			await flume.start();

			expect(flume.status().memory).toEqual({
				usedBytes: 250,
				maxBytes: 1_000,
			});
		});

		it("shows the memory use as a value the host cannot change", async () => {
			broker.reportMemory({ usedBytes: 250, maxBytes: 1_000 });

			await flume.start();

			expect(Object.isFrozen(flume.status().memory)).toBe(true);
		});

		it("reports a read of a subscription that fails", async () => {
			registerCharge(flume);
			subscribeToOrders(flume, "refund");
			await flume.start();

			broker.failReads(
				(sub) => sub.name === "charge",
				new Error("LOADING the dataset is loading"),
			);

			expect(probe.readFailedCalls).toEqual([
				{
					sub: {
						topic: "orders",
						namespace: "billing",
						subscription: "charge",
						delivery: DeliveryMode.Competing,
					},
					error: observedFailure({
						name: "Error",
						message: "LOADING the dataset is loading",
					}),
				},
			]);
		});

		it("leaves a subscription running whose read fails", async () => {
			const charge = registerCharge(flume);
			await flume.start();

			broker.failReads((sub) => sub.name === "charge", new Error("LOADING"));

			expect(charge.state).toEqual({ status: "running" });
		});

		it("reports no failed read when a subscription stops", async () => {
			registerCharge(flume);
			await flume.start();

			await flume.stop();

			expect(probe.readFailedCalls).toEqual([]);
		});

		it("reports a read the broker refuses to end while the subscription stops", async () => {
			registerCharge(flume);
			await flume.start();
			broker.refuseReadEndsWith(new Error("NOPERM CLIENT UNBLOCK"));

			await flume.stop();

			expect(probe.readFailedCalls.map((call) => call.error)).toEqual([
				observedFailure({ name: "Error", message: "NOPERM CLIENT UNBLOCK" }),
			]);
		});

		it("ends a subscription whose position is deleted as lost while its entry is active", async () => {
			const charge = registerCharge(flume);
			await flume.start();

			server.state.deletePosition(ordersSubscription("charge"));

			expect(await charge.terminal).toEqual(
				expect.objectContaining({
					reason: "lost",
					cause: expect.any(TopologyLostError),
				}),
			);
		});

		it("ends a subscription whose position a retire deleted as retired", async () => {
			const charge = registerCharge(flume);
			await flume.start();

			retireSubscription(server, "charge");
			server.state.deletePosition(ordersSubscription("charge"));

			expect(await charge.terminal).toEqual(
				expect.objectContaining({ status: "terminal", reason: "retired" }),
			);
		});

		it("ends the subscriptions of a topic whose stream a retire deleted as retired", async () => {
			const charge = registerCharge(flume);
			await flume.start();

			retireTopic(server, "orders");
			server.state.deleteTopic(new Topic("orders"));

			expect(await charge.terminal).toEqual(
				expect.objectContaining({ status: "terminal", reason: "retired" }),
			);
		});

		it("creates a broadcast position deleted while its entry is active again and records the loss", async () => {
			flume.topic("orders");
			const notify = subscribeToOrders(flume, "notify", {
				delivery: DeliveryMode.Broadcast,
			});
			await flume.start();

			server.state.deletePosition(ordersSubscription("notify"));
			await elapse(clock, MAX_RECONNECT_DELAY_MS);

			expect({
				state: notify.state,
				positions: server.state.instancePositions(new Topic("orders"), 0)
					.length,
				lost: flume.status().gaps.map(({ unknown }) => unknown.count),
			}).toEqual({ state: { status: "running" }, positions: 1, lost: [1] });
		});

		it("creates a deleted broadcast position again once the server takes it", async () => {
			flume.topic("orders");
			const notify = subscribeToOrders(flume, "notify", {
				delivery: DeliveryMode.Broadcast,
			});
			await flume.start();
			const restore = server.state.failPositionCreatesWith(
				new TopologyWriteRefusedError("unavailable"),
			);
			server.state.deletePosition(ordersSubscription("notify"));
			await nextTurn();

			restore();
			await elapse(clock, MAX_RECONNECT_DELAY_MS);

			expect({
				state: notify.state,
				positions: server.state.instancePositions(new Topic("orders"), 0)
					.length,
			}).toEqual({ state: { status: "running" }, positions: 1 });
		});

		describe("when a periodic re-read finds a retired entry whose resources the server refuses to delete", () => {
			const denied = new TopologyWriteRefusedError("permission");

			it("ends the subscription of a retired subscription entry as retired", async () => {
				server.state.failPositionDeletesWith(denied);
				const charge = registerCharge(flume);
				await flume.start();
				retireSubscription(server, "charge");

				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				expect(charge.state).toEqual(
					expect.objectContaining({ status: "terminal", reason: "retired" }),
				);
			});

			it("ends the subscriptions of a retired topic entry as retired", async () => {
				server.state.failTopicDeletesWith(denied);
				server.state.failPositionDeletesWith(denied);
				const charge = registerCharge(flume);
				await flume.start();
				retireTopic(server, "orders");

				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				expect(charge.state).toEqual(
					expect.objectContaining({ status: "terminal", reason: "retired" }),
				);
			});
		});

		describe("when the first re-read after a broadcast position's deletion fails", () => {
			it("re-reads again and ends the retired subscription without creating its position", async () => {
				flume.topic("orders");
				const notify = subscribeToOrders(flume, "notify", {
					delivery: DeliveryMode.Broadcast,
				});
				await flume.start();
				retireSubscription(server, "notify");
				const restore = broker.failEntryReadsWith(
					new Error("connection reset"),
					{ topic: "orders", subscription: "notify" },
				);

				server.state.deletePosition(ordersSubscription("notify"));
				await nextTurn();
				restore();
				await elapse(clock, MAX_RECONNECT_DELAY_MS);

				expect({
					state: notify.state,
					positions: server.state.instancePositions(new Topic("orders"), 0),
				}).toEqual({
					state: expect.objectContaining({
						status: "terminal",
						reason: "retired",
					}),
					positions: [],
				});
			});
		});
	});

	describe("status", () => {
		it("reports the broker disconnected before start", () => {
			expect(flume.status().connected).toBe(false);
		});

		it("reports the broker connected once started", async () => {
			await flume.start();

			expect(flume.status().connected).toBe(true);
		});

		it("reports the broker disconnected while its connection is down", async () => {
			await flume.start();

			broker.dropConnection();

			expect(flume.status().connected).toBe(false);
		});

		it("reports the broker connected again once its connection returns", async () => {
			await flume.start();
			const restore = broker.dropConnection();

			restore();

			expect(flume.status().connected).toBe(true);
		});
	});
});
