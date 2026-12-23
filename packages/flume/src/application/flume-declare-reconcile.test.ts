import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DEFAULT_PARKING_AGE_MS } from "../domain/subscription";
import {
	DeliveryMode,
	Flume,
	InvalidDeclarationError,
	Retention,
	RetryPolicy,
	Topic,
	TopologyMismatchError,
} from "../index";
import { anError } from "../test-support/an-error";
import { Deployment } from "../test-support/deployment";
import { ordersSubscription } from "../test-support/orders-subscription";
import { ordersWith } from "../test-support/orders-with";
import { rejectionOf } from "../test-support/rejection-of";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";

describe(Flume, () => {
	const startedAt = new Date("2026-06-18T12:00:00.000Z");
	const lowestJitter = 0;
	let server: FakeServer;
	let clock: FakeClock;
	let flume: Flume;
	let deployment: Deployment;

	beforeEach(() => {
		server = new FakeServer();
		deployment = new Deployment(server);
		clock = new FakeClock(startedAt);
		flume = deployment.instance({
			clock,
			random: new FakeRandom(lowestJitter),
		});
	});

	afterEach(() => deployment.stop());

	describe("declare", () => {
		describe("with reconcile", () => {
			const hourly = Retention.untilAcknowledged({ maxAgeMs: 3_600_000 });
			const daily = Retention.untilAcknowledged({ maxAgeMs: 86_400_000 });
			const orders = new Topic("orders");

			it("writes an owned topic's changed settings to its entry, keeping its owner and first declaration time", async () => {
				await deployment.started(
					(earlier) => earlier.topic("orders", { retention: hourly }),
					{ clock },
				);
				clock.advance(1_000);
				flume.topic("orders", { retention: daily });

				await flume.declare({ reconcile: true });

				expect(server.topicEntry("orders")).toEqual({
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
				await deployment.started(ordersWith(["charge"]), { clock });
				clock.advance(1_000);
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
					{
						retry: new RetryPolicy({ maxAttempts: 8 }),
					},
				);

				await flume.declare({ reconcile: true });

				expect(
					server.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "charge",
					}),
				).toEqual({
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
				await deployment.started(
					(earlier) =>
						earlier.topic("orders", {
							retention: Retention.window({
								maxAgeMs: 3_600_000,
								maxEntries: 1,
							}),
						}),
					{ clock },
				);
				server.append(orders, new Uint8Array([1]), 0);
				flume.topic("orders", {
					retention: Retention.window({ maxAgeMs: 3_600_000, maxEntries: 2 }),
				});

				await flume.declare({ reconcile: true });

				expect(server.isFull(orders, new Uint8Array([2]))).toBe(false);
			});

			it("changes the settings the broker holds for a subscription's position in place", async () => {
				await deployment.started(ordersWith(["charge"]), { clock });
				const charge = ordersSubscription("charge");
				server.seedPosition(charge, [
					{ field: "ack_wait", declared: 60_000, actual: 30_000 },
				]);
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);

				await flume.declare({ reconcile: true });

				expect(server.inspectPosition(charge)).toEqual({
					kind: "present",
					settings: [{ field: "ack_wait", declared: 60_000, actual: 60_000 }],
				});
			});

			it("writes a broadcast subscription's changed settings to its entry, which has no position in a deploy step", async () => {
				const earlier = await deployment.started(
					(earlier) => {
						earlier.topic("orders");
						earlier.on(
							{ topic: "orders", subscription: "refresh" },
							new RecordingHandler(),
							{
								delivery: DeliveryMode.Broadcast,
							},
						);
					},
					{ clock },
				);
				await earlier.stop();
				server.deletePosition(ordersSubscription("refresh"));
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "refresh" },
					new RecordingHandler(),
					{
						delivery: DeliveryMode.Broadcast,
						retry: new RetryPolicy({ maxAttempts: 8 }),
					},
				);

				await flume.declare({ reconcile: true });

				expect(
					server.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "refresh",
					}),
				).toMatchObject({ settings: { maxAttempts: 8 } });
			});

			it("declares a registered subscription that has no entry yet", async () => {
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);

				await flume.declare({ reconcile: true });

				expect(
					server.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "charge",
					}),
				).toMatchObject({ settings: { maxAttempts: 5 } });
			});

			describe("when another writer wins its first write", () => {
				it("writes the declared settings on a later attempt", async () => {
					await deployment.started(
						(earlier) => earlier.topic("orders", { retention: hourly }),
						{ clock },
					);
					server.loseNextEntryReplacement();
					flume.topic("orders", { retention: daily });

					await flume.declare({ reconcile: true });

					expect(server.topicEntry("orders")).toMatchObject({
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
					await deployment.started(
						(earlier) => earlier.topic("orders", { retention: hourly }),
						{ clock },
					);
					flume.topic("orders", { retention: hourlyWindow });

					const failure = await rejectionOf(flume.declare({ reconcile: true }));

					expect(failure).toBeInstanceOf(TopologyMismatchError);
					expect(failure).toMatchObject({ field: "strategy" });
				});

				it("writes no entry of the declaration", async () => {
					await deployment.started(
						(earlier) => {
							earlier.topic("invoices", { retention: hourly });
							earlier.topic("orders", { retention: hourly });
						},
						{ clock },
					);
					const invoices = server.topicEntry("invoices");
					flume.topic("invoices", { retention: daily });
					flume.topic("orders", { retention: hourlyWindow });

					await rejectionOf(flume.declare({ reconcile: true }));

					expect(server.topicEntry("invoices")).toEqual(invoices);
				});
			});

			describe("when a new subscription asks for messages its topic does not retain", () => {
				const archive = { topic: "orders", subscription: "archive" };

				it("refuses the reconcile naming the start", async () => {
					flume.topic("orders", { retention: hourly });
					flume.on(archive, new RecordingHandler(), { from: "retained" });

					const failure = await rejectionOf(flume.declare({ reconcile: true }));

					expect(failure).toEqual(
						anError(InvalidDeclarationError, { field: "from" }),
					);
				});

				it("writes no entry of the declaration", async () => {
					await deployment.started(
						(earlier) => earlier.topic("orders", { retention: hourly }),
						{ clock },
					);
					const recorded = server.topicEntry("orders");
					flume.topic("orders", { retention: daily });
					flume.on(archive, new RecordingHandler(), { from: "retained" });

					await rejectionOf(flume.declare({ reconcile: true }));

					expect(server.topicEntry("orders")).toEqual(recorded);
				});
			});

			describe("when a subscription's delivery changes", () => {
				it("refuses the reconcile with a topology mismatch naming the delivery", async () => {
					await deployment.started(ordersWith(["charge"]), { clock });
					flume.topic("orders");
					flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
						{
							delivery: DeliveryMode.Broadcast,
						},
					);

					const failure = await rejectionOf(flume.declare({ reconcile: true }));

					expect(failure).toBeInstanceOf(TopologyMismatchError);
					expect(failure).toMatchObject({ field: "delivery" });
				});

				it("writes no entry of the declaration", async () => {
					await deployment.started(
						(earlier) => {
							earlier.topic("orders");
							earlier.on(
								{ topic: "orders", subscription: "audit" },
								new RecordingHandler(),
							);
							earlier.on(
								{ topic: "orders", subscription: "charge" },
								new RecordingHandler(),
							);
						},
						{ clock },
					);
					const audit = server.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "audit",
					});
					flume.topic("orders");
					flume.on(
						{ topic: "orders", subscription: "audit" },
						new RecordingHandler(),
						{
							retry: new RetryPolicy({ maxAttempts: 8 }),
						},
					);
					flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
						{
							delivery: DeliveryMode.Broadcast,
						},
					);

					await rejectionOf(flume.declare({ reconcile: true }));

					expect(
						server.subscriptionEntry({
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
					const orders = server.topicEntry("orders");
					flume.topic("orders", { retention: daily });

					await flume.declare({ reconcile: true });

					expect(server.topicEntry("orders")).toEqual(orders);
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
					server.append(orders, new Uint8Array([1]), 0);
					flume.topic("orders", {
						retention: Retention.window({ maxAgeMs: 3_600_000, maxEntries: 2 }),
					});

					await flume.declare({ reconcile: true });

					expect(server.isFull(orders, new Uint8Array([2]))).toBe(true);
				});

				it("reports each setting its entry holds differently as drift", async () => {
					await deployment.started(
						(earlier) => earlier.topic("orders", { retention: hourly }),
						{ clock, namespace: "shipping" },
					);
					flume.topic("orders", { retention: daily });

					await flume.declare({ reconcile: true });

					expect(flume.status().drift).toEqual([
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
