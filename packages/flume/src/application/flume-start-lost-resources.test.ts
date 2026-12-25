import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { RetryPolicy } from "../adapter";
import {
	Flume,
	PermanentFailure,
	PublishRejectedError,
	type SubscriptionHealth,
	Topic,
	TopologyLostError,
} from "../index";
import { ParkingLostError } from "../ports/parking-lost-error";
import { anError } from "../test-support/an-error";
import { Deployment } from "../test-support/deployment";
import { nextTurn } from "../test-support/next-turn";
import { ordersSubscription } from "../test-support/orders-subscription";
import { ordersWith } from "../test-support/orders-with";
import { registerCharge } from "../test-support/register-charge";
import { RejectingHandler } from "../test-support/rejecting-handler";
import { rejectionOf } from "../test-support/rejection-of";
import { subscribeToOrders } from "../test-support/subscribe-to-orders";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";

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

	describe("start", () => {
		describe("when a resource an earlier instance declared was deleted", () => {
			const lost = {
				status: "terminal",
				reason: "lost",
				cause: expect.any(TopologyLostError),
			} as const;

			it("ends a subscription whose position is gone as lost", async () => {
				await deployment.startedAndStopped(ordersWith(["charge"]));
				server.state.deletePosition(ordersSubscription("charge"));
				const health = registerCharge(flume);

				await flume.start();

				expect(health.state).toEqual(lost);
			});

			it("leaves a lost position deleted", async () => {
				await deployment.startedAndStopped(ordersWith(["charge"]));
				const charge = ordersSubscription("charge");
				server.state.deletePosition(charge);
				registerCharge(flume);

				await flume.start();

				expect(server.state.inspectPosition(charge)).toEqual({
					kind: "absent",
					lost: ["messages"],
				});
			});

			it("reports the lost subscription's end to the probe", async () => {
				await deployment.startedAndStopped(ordersWith(["charge"]));
				server.state.deletePosition(ordersSubscription("charge"));
				registerCharge(flume);

				await flume.start();

				expect(probe.subscriptionEndedCalls).toEqual([
					expect.objectContaining({
						topic: "orders",
						subscription: "charge",
						reason: "lost",
					}),
				]);
			});

			it("adds a gap of unknown size to the status of a subscription whose position is gone", async () => {
				await deployment.startedAndStopped(ordersWith(["charge"]));
				server.state.deletePosition(ordersSubscription("charge"));
				registerCharge(flume);

				await flume.start();
				await nextTurn();

				expect(flume.status().gaps).toEqual([
					{
						topic: "orders",
						namespace: "billing",
						subscription: "charge",
						neverDelivered: { count: 0, bound: "exact" },
						removedWhilePending: { count: 0, bound: "exact" },
						unknown: { count: 1, bound: "unknown" },
						parkedExpired: { count: 0, bound: "exact" },
						parkedUnknown: { count: 0, bound: "unknown" },
					},
				]);
			});

			it("reports the lost subscription's gap of unknown size to the probe", async () => {
				await deployment.startedAndStopped(ordersWith(["charge"]));
				server.state.deletePosition(ordersSubscription("charge"));
				registerCharge(flume);

				await flume.start();
				await nextTurn();

				expect(probe.gapCalls).toEqual([
					{
						topic: "orders",
						namespace: "billing",
						subscription: "charge",
						cause: "unknown",
						count: 1,
						bound: "unknown",
					},
				]);
			});

			it("starts the subscriptions whose resources survive", async () => {
				await deployment.startedAndStopped(ordersWith(["charge", "audit"]));
				server.state.deletePosition(ordersSubscription("charge"));
				registerCharge(flume);
				const audit = subscribeToOrders(flume, "audit");

				await flume.start();

				expect(audit.state).toEqual({ status: "running" });
			});

			it("ends every subscription of a topic whose stream is gone as lost", async () => {
				await deployment.startedAndStopped(ordersWith(["charge", "audit"]));
				server.state.deleteTopic(new Topic("orders"));
				const charge = registerCharge(flume);
				const audit = subscribeToOrders(flume, "audit");

				await flume.start();

				expect([charge.state, audit.state]).toEqual([lost, lost]);
			});

			it("ends a subscription new to a lost topic as lost", async () => {
				await deployment.startedAndStopped(ordersWith([]));
				server.state.deleteTopic(new Topic("orders"));
				flume.topic("orders");
				const refund = subscribeToOrders(flume, "refund");

				await flume.start();

				expect(refund.state).toEqual(lost);
			});

			it("ends a subscription new to a lost topic another namespace declared as lost", async () => {
				await deployment.startedOwnerOf("orders");
				server.state.deleteTopic(new Topic("orders"));
				const charge = subscribeToOrders(flume, "charge");

				await flume.start();

				expect(charge.state).toEqual(lost);
			});

			it("leaves a lost topic stream deleted", async () => {
				await deployment.startedAndStopped(ordersWith([]));
				server.state.deleteTopic(new Topic("orders"));
				flume.topic("orders");

				await flume.start();

				expect(server.state.inspectTopic(new Topic("orders"))).toEqual({
					kind: "absent",
				});
			});

			it("rejects an emit to a lost topic with reason lost", async () => {
				await deployment.startedAndStopped(ordersWith([]));
				server.state.deleteTopic(new Topic("orders"));
				flume.topic("orders");
				await flume.start();

				const rejection = await rejectionOf(flume.emit("orders", "payload"));

				expect(rejection).toEqual(
					anError(PublishRejectedError, { reason: "lost" }),
				);
			});

			describe("when the subscription's parking was deleted while no instance ran", () => {
				let health: SubscriptionHealth;

				beforeEach(async () => {
					await deployment.startedAndStopped(ordersWith(["charge"]));
					server.state.deleteParking(ordersSubscription("charge"));
					health = registerCharge(flume);
				});

				it("ends the subscription as its parking lost", async () => {
					await flume.start();

					expect(health.state).toEqual({
						status: "terminal",
						reason: "lost",
						cause: expect.any(ParkingLostError),
					});
				});

				it("adds an unknown count to the subscription's expired parked messages, and no gap", async () => {
					await flume.start();
					await nextTurn();

					expect(flume.status().gaps).toEqual([
						expect.objectContaining({
							subscription: "charge",
							unknown: { count: 0, bound: "unknown" },
							parkedUnknown: { count: 1, bound: "unknown" },
						}),
					]);
				});

				describe("when the position went with it", () => {
					it("adds both a gap and an expired parked count", async () => {
						server.state.deletePosition(ordersSubscription("charge"));

						await flume.start();
						await nextTurn();

						expect(flume.status().gaps).toEqual([
							expect.objectContaining({
								subscription: "charge",
								unknown: { count: 1, bound: "unknown" },
								parkedUnknown: { count: 1, bound: "unknown" },
							}),
						]);
					});
				});
			});
		});

		describe("when a park finds the subscription's parking deleted", () => {
			beforeEach(async () => {
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RejectingHandler(
						new PermanentFailure("the order cannot be charged"),
					),
					{ retry: new RetryPolicy({ maxAttempts: 1 }) },
				);
				await flume.start();
				server.state.deleteParking(ordersSubscription("charge"));

				await flume.emit("orders", "one");
				await broker.idle();
				await nextTurn();
			});

			it("adds an unknown count to the subscription's expired parked messages, and no gap", () => {
				expect(flume.status().gaps).toEqual([
					expect.objectContaining({
						subscription: "charge",
						unknown: { count: 0, bound: "unknown" },
						parkedUnknown: { count: 1, bound: "unknown" },
					}),
				]);
			});

			it("reports that count to the probe as expired parked messages of unknown number", () => {
				expect({
					gaps: probe.gapCalls,
					expired: probe.parkedExpiredCalls,
				}).toEqual({
					gaps: [],
					expired: [
						{
							topic: "orders",
							namespace: "billing",
							subscription: "charge",
							count: 1,
							bound: "unknown",
						},
					],
				});
			});
		});
	});
});
