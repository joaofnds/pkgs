import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { RetryPolicy } from "../adapter";
import { DEFAULT_PARKING_AGE_MS } from "../domain/subscription";
import {
	DeclarationIncompleteError,
	DeliveryMode,
	Flume,
	InvalidDeclarationError,
	Retention,
	Topic,
	TopologyMismatchError,
} from "../index";
import { anError } from "../test-support/an-error";
import { chargeEntry } from "../test-support/charge-entry";
import { Deployment } from "../test-support/deployment";
import { ordersSubscription } from "../test-support/orders-subscription";
import { ordersWith } from "../test-support/orders-with";
import { registerCharge } from "../test-support/register-charge";
import { rejectionOf } from "../test-support/rejection-of";
import { retireSubscription } from "../test-support/retire-subscription";
import { subscribeToOrders } from "../test-support/subscribe-to-orders";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";

describe(Flume, () => {
	const startedAt = new Date("2026-06-18T12:00:00.000Z");
	let server: FakeServer;
	let clock: FakeClock;
	let flume: Flume;
	let deployment: Deployment;

	beforeEach(() => {
		server = new FakeServer();
		clock = new FakeClock(startedAt);
		deployment = new Deployment(server, clock);
		flume = deployment.instance();
	});

	afterEach(() => deployment.stop());

	describe("declare", () => {
		describe("with reconcile", () => {
			const hourly = Retention.untilAcknowledged({ maxAgeMs: 3_600_000 });
			const daily = Retention.untilAcknowledged({ maxAgeMs: 86_400_000 });
			const orders = new Topic("orders");

			it("writes an owned topic's changed settings to its entry, keeping its owner and first declaration time", async () => {
				await deployment.started((earlier) =>
					earlier.topic("orders", { retention: hourly }),
				);
				clock.advance(1_000);
				flume.topic("orders", { retention: daily });

				await flume.declare({ reconcile: true });

				expect(server.state.topicEntry("orders")).toEqual({
					version: 1,
					owner: "billing",
					declaredAt: startedAt.getTime(),
					state: "active",
					settings: {
						strategy: "untilAcknowledged",
						maxAgeMs: 86_400_000,
						deduplicationWindowMs: 120_000,
					},
				});
			});

			it("writes a subscription's changed maximum attempts to its entry, keeping its first declaration time", async () => {
				await deployment.started(ordersWith(["charge"]));
				clock.advance(1_000);
				registerCharge(flume, {
					retry: new RetryPolicy({ maxAttempts: 8 }),
				});

				await flume.declare({ reconcile: true });

				expect(chargeEntry(server)).toEqual({
					version: 1,
					owner: "billing",
					declaredAt: startedAt.getTime(),
					state: "active",
					settings: {
						delivery: "competing",
						leaseMs: 30_000,
						maxAttempts: 8,
						parkingAgeMs: DEFAULT_PARKING_AGE_MS,
					},
				});
			});

			it("changes the limits the broker holds for an owned topic in place", async () => {
				await deployment.started((earlier) =>
					earlier.topic("orders", {
						retention: Retention.window({
							maxAgeMs: 3_600_000,
							maxEntries: 1,
						}),
					}),
				);
				server.state.append(orders, new Uint8Array([1]), 0);
				flume.topic("orders", {
					retention: Retention.window({ maxAgeMs: 3_600_000, maxEntries: 2 }),
				});

				await flume.declare({ reconcile: true });

				expect(server.state.isFull(orders, new Uint8Array([2]))).toBe(false);
			});

			it("changes the settings the broker holds for a subscription's position in place", async () => {
				await deployment.started(ordersWith(["charge"]));
				const charge = ordersSubscription("charge");
				server.state.seedPosition(charge, [
					{ field: "ack_wait", declared: 60_000, actual: 30_000 },
				]);
				registerCharge(flume);

				await flume.declare({ reconcile: true });

				expect(server.state.inspectPosition(charge)).toEqual({
					kind: "present",
					settings: [{ field: "ack_wait", declared: 60_000, actual: 60_000 }],
				});
			});

			it("writes a broadcast subscription's changed settings to its entry, which has no position in a deploy step", async () => {
				await deployment.startedAndStopped(
					ordersWith(["refresh"], { delivery: DeliveryMode.Broadcast }),
				);
				flume.topic("orders");
				subscribeToOrders(flume, "refresh", {
					delivery: DeliveryMode.Broadcast,
					retry: new RetryPolicy({ maxAttempts: 8 }),
				});

				await flume.declare({ reconcile: true });

				expect(
					server.state.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "refresh",
					}),
				).toMatchObject({ settings: { maxAttempts: 8 } });
			});

			it("declares a registered subscription that has no entry yet", async () => {
				registerCharge(flume);

				await flume.declare({ reconcile: true });

				expect(chargeEntry(server)).toMatchObject({
					settings: { maxAttempts: 5 },
				});
			});

			describe("when another writer wins its first write", () => {
				it("writes the declared settings on a later attempt", async () => {
					await deployment.started((earlier) =>
						earlier.topic("orders", { retention: hourly }),
					);
					server.state.loseNextEntryReplacement();
					flume.topic("orders", { retention: daily });

					await flume.declare({ reconcile: true });

					expect(server.state.topicEntry("orders")).toMatchObject({
						settings: {
							strategy: "untilAcknowledged",
							maxAgeMs: 86_400_000,
							deduplicationWindowMs: 120_000,
						},
					});
				});
			});

			describe("when a topic's strategy changes", () => {
				const hourlyWindow = Retention.window({ maxAgeMs: 3_600_000 });

				it("refuses the reconcile with a topology mismatch naming the strategy", async () => {
					await deployment.started((earlier) =>
						earlier.topic("orders", { retention: hourly }),
					);
					flume.topic("orders", { retention: hourlyWindow });

					const failure = await rejectionOf(flume.declare({ reconcile: true }));

					expect(failure).toBeInstanceOf(TopologyMismatchError);
					expect(failure).toMatchObject({ field: "topic.retention" });
				});

				it("writes no entry of the declaration", async () => {
					await deployment.started((earlier) => {
						earlier.topic("invoices", { retention: hourly });
						earlier.topic("orders", { retention: hourly });
					});
					const invoices = server.state.topicEntry("invoices");
					flume.topic("invoices", { retention: daily });
					flume.topic("orders", { retention: hourlyWindow });

					await rejectionOf(flume.declare({ reconcile: true }));

					expect(server.state.topicEntry("invoices")).toEqual(invoices);
				});
			});

			describe("when a declared subscription asks for messages its topic does not retain", () => {
				it("changes its settings all the same, since it starts from its position", async () => {
					await deployment.started(ordersWith(["charge"]));
					registerCharge(flume, {
						from: "retained",
						retry: new RetryPolicy({ maxAttempts: 8 }),
					});

					await flume.declare({ reconcile: true });

					expect(chargeEntry(server)).toMatchObject({
						settings: { maxAttempts: 8 },
					});
				});
			});

			describe("when a subscription is retired and its position still exists", () => {
				it("names the subscription as retired, leaving its entry as it is", async () => {
					await deployment.declared(ordersWith(["charge"]));
					retireSubscription(server, "charge");
					const retired = chargeEntry(server);
					registerCharge(flume, { retry: { maxAttempts: 8 } });

					const refusal = await rejectionOf(flume.declare({ reconcile: true }));

					expect({ refusal, entry: chargeEntry(server) }).toEqual({
						refusal: anError(DeclarationIncompleteError, {
							targets: [
								{ topic: "orders", subscription: "charge", reason: "retired" },
							],
						}),
						entry: retired,
					});
				});
			});

			describe("when a new subscription asks for messages its topic does not retain", () => {
				const archive = { topic: "orders", subscription: "archive" };

				it("refuses the reconcile naming the start", async () => {
					flume.topic("orders", { retention: hourly });
					flume.on(archive, new RecordingHandler(), { from: "retained" });

					const failure = await rejectionOf(flume.declare({ reconcile: true }));

					expect(failure).toEqual(
						anError(InvalidDeclarationError, {
							message:
								'subscription.from must be new for subscription "archive" on topic "orders", unless that topic keeps its events with Retention.window',
						}),
					);
				});

				it("creates no topic of the declaration", async () => {
					flume.topic("orders", { retention: hourly });
					flume.on(archive, new RecordingHandler(), { from: "retained" });

					await rejectionOf(flume.declare({ reconcile: true }));

					expect(server.state.topicEntry("orders")).toBeUndefined();
				});

				it("writes no entry of the declaration", async () => {
					await deployment.started((earlier) =>
						earlier.topic("orders", { retention: hourly }),
					);
					const recorded = server.state.topicEntry("orders");
					flume.topic("orders", { retention: daily });
					flume.on(archive, new RecordingHandler(), { from: "retained" });

					await rejectionOf(flume.declare({ reconcile: true }));

					expect(server.state.topicEntry("orders")).toEqual(recorded);
				});
			});

			describe("when a new subscription asks for messages that the recorded topic of another namespace does not retain", () => {
				it("writes no entry of the declaration", async () => {
					await deployment.started(
						(earlier) => earlier.topic("orders", { retention: hourly }),
						{ clock, namespace: "shipping" },
					);
					flume.topic("invoices");
					flume.topic("orders", {
						retention: Retention.window({ maxAgeMs: 3_600_000 }),
					});
					subscribeToOrders(flume, "charge", { from: "retained" });

					await rejectionOf(flume.declare({ reconcile: true }));

					expect(server.state.topicEntry("invoices")).toBeUndefined();
				});
			});

			describe("when a subscription's delivery changes", () => {
				it("refuses the reconcile with a topology mismatch naming the delivery", async () => {
					await deployment.started(ordersWith(["charge"]));
					registerCharge(flume, {
						delivery: DeliveryMode.Broadcast,
					});

					const failure = await rejectionOf(flume.declare({ reconcile: true }));

					expect(failure).toBeInstanceOf(TopologyMismatchError);
					expect(failure).toMatchObject({ field: "subscription.delivery" });
				});

				it("writes no entry of the declaration", async () => {
					await deployment.started((earlier) => {
						earlier.topic("orders");
						subscribeToOrders(earlier, "audit");
						subscribeToOrders(earlier, "charge");
					});
					const audit = server.state.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "audit",
					});
					flume.topic("orders");
					subscribeToOrders(flume, "audit", {
						retry: new RetryPolicy({ maxAttempts: 8 }),
					});
					subscribeToOrders(flume, "charge", {
						delivery: DeliveryMode.Broadcast,
					});

					await rejectionOf(flume.declare({ reconcile: true }));

					expect(
						server.state.subscriptionEntry({
							topic: "orders",
							namespace: "billing",
							name: "audit",
						}),
					).toEqual(audit);
				});
			});

			describe("when another namespace owns the topic", () => {
				it("leaves its entry as it is", async () => {
					await deployment.started(
						(earlier) => earlier.topic("orders", { retention: hourly }),
						{ clock, namespace: "shipping" },
					);
					const orders = server.state.topicEntry("orders");
					flume.topic("orders", { retention: daily });

					await flume.declare({ reconcile: true });

					expect(server.state.topicEntry("orders")).toEqual(orders);
				});

				it("leaves the limits the broker holds for it as they are", async () => {
					await deployment.started(
						(earlier) =>
							earlier.topic("orders", {
								retention: Retention.window({
									maxAgeMs: 3_600_000,
									maxEntries: 1,
								}),
							}),
						{ clock, namespace: "shipping" },
					);
					server.state.append(orders, new Uint8Array([1]), 0);
					flume.topic("orders", {
						retention: Retention.window({ maxAgeMs: 3_600_000, maxEntries: 2 }),
					});

					await flume.declare({ reconcile: true });

					expect(server.state.isFull(orders, new Uint8Array([2]))).toBe(true);
				});

				it("reports its owner, and each setting its entry holds differently, as drift", async () => {
					await deployment.started(
						(earlier) => earlier.topic("orders", { retention: hourly }),
						{ clock, namespace: "shipping" },
					);
					flume.topic("orders", { retention: daily });

					await flume.declare({ reconcile: true });

					expect(flume.status().drift).toEqual([
						{
							topic: "orders",
							field: "owner",
							declared: "billing",
							actual: "shipping",
						},
						{
							topic: "orders",
							field: "maxAgeMs",
							declared: 86_400_000,
							actual: 3_600_000,
						},
					]);
				});
			});
		});
	});
});
