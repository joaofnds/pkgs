import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	Flume,
	Retention,
	RetryPolicy,
	type SubscriptionHealth,
	Topic,
	TopologyReadRefusedError,
} from "../index";
import { chargeAttemptsDrift } from "../test-support/charge-attempts-drift";
import { advanceInSteps } from "../test-support/clock-steps";
import { Deployment } from "../test-support/deployment";
import { elapse } from "../test-support/elapse";
import { nextTurn } from "../test-support/event-loop-turn";
import { HeldHandler } from "../test-support/held-handler";
import { ordersSubscription } from "../test-support/orders-subscription";
import { ordersWith } from "../test-support/orders-with";
import { passRetryDelays } from "../test-support/pass-retry-delays";
import { startCharge } from "../test-support/start-charge";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";

describe(Flume, () => {
	const lowestJitter = 0;
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;
	let probe: FakeProbe;
	let flume: Flume;
	let deployment: Deployment;

	beforeEach(() => {
		server = new FakeServer();
		deployment = new Deployment(server);
		clock = new FakeClock();
		probe = new FakeProbe();
		flume = deployment.instance({
			clock,
			random: new FakeRandom(lowestJitter),
			probe,
		});
		broker = server.broker(flume.instanceId);
	});

	afterEach(() => deployment.stop());

	describe("start", () => {
		describe("when the broker already holds the declared resources", () => {
			const charge = ordersSubscription("charge");

			beforeEach(() => {
				server.seedTopic(new Topic("orders"), [
					{ field: "max_msgs", declared: -1, actual: 1_000 },
					{ field: "replicas", declared: 1, actual: 1 },
				]);
				server.seedPosition(charge, [
					{ field: "ack_wait", declared: 30_000, actual: 5_000 },
				]);
			});

			it("writes each resource's record entry", async () => {
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);

				await flume.start();

				expect([
					server.topicEntry("orders"),
					server.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "charge",
					}),
				]).toEqual([
					expect.objectContaining({ owner: "billing", state: "active" }),
					expect.objectContaining({ owner: "billing", state: "active" }),
				]);
			});

			it("reports each broker setting that differs as topology drift", async () => {
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);

				await flume.start();

				expect(probe.topologyDrifts).toEqual([
					{ topic: "orders", field: "max_msgs", declared: -1, actual: 1_000 },
					{
						topic: "orders",
						namespace: "billing",
						subscription: "charge",
						field: "ack_wait",
						declared: 30_000,
						actual: 5_000,
					},
				]);
			});

			it("reports the drift in its status", async () => {
				flume.topic("orders");

				await flume.start();

				expect(flume.status().drift).toEqual([
					{ topic: "orders", field: "max_msgs", declared: -1, actual: 1_000 },
				]);
			});
		});

		describe("when an earlier instance declared different settings", () => {
			const hourly = Retention.untilAcknowledged({ maxAgeMs: 3_600_000 });
			const daily = Retention.untilAcknowledged({ maxAgeMs: 86_400_000 });
			let untilReleased: HeldHandler;

			beforeEach(() => {
				untilReleased = new HeldHandler();
			});

			afterEach(() => untilReleased.release());

			it("reports a topic setting its record holds differently as topology drift", async () => {
				await deployment.started((earlier) =>
					earlier.topic("orders", { retention: hourly }),
				);
				flume.topic("orders", { retention: daily });

				await flume.start();

				expect(probe.topologyDrifts).toEqual([
					{
						topic: "orders",
						field: "maxAgeMs",
						declared: 86_400_000,
						actual: 3_600_000,
					},
				]);
			});

			it("extends a delivery it holds every third of the lease its record holds", async () => {
				await deployment.declared(
					ordersWith(["charge"], {
						leaseMs: 6_000,
					}),
				);
				flume.topic("orders");
				flume.on({ topic: "orders", subscription: "charge" }, untilReleased, {
					leaseMs: 60_000,
				});
				await flume.start();
				await flume.emit("orders", 1);
				await nextTurn();

				await advanceInSteps(clock, { steps: 3, stepMs: 2_000 });

				expect(broker.deliveries.map((msg) => msg.extensions)).toEqual([3]);
			});

			it("extends a delivery it holds every third of the lease a reconcile records, from the next re-read", async () => {
				flume.topic("orders");
				flume.on({ topic: "orders", subscription: "charge" }, untilReleased, {
					leaseMs: 6_000,
				});
				await flume.start();
				await flume.emit("orders", 1);
				await nextTurn();
				await deployment.reconciled(
					ordersWith(["charge"], { leaseMs: 60_000 }),
				);
				await advanceInSteps(clock, { steps: 31, stepMs: 2_000 });
				const [held] = broker.deliveries;
				const extendedUnderOldLease = held.extensions;

				await advanceInSteps(clock, { steps: 6, stepMs: 10_000 });

				expect([extendedUnderOldLease, held.extensions]).toEqual([31, 34]);
			});

			it("extends a delivery it holds at once when a re-read finds a shorter lease, so the broker gives it to no one else", async () => {
				flume.topic("orders");
				flume.on({ topic: "orders", subscription: "charge" }, untilReleased, {
					leaseMs: 60_000,
				});
				await flume.start();
				await deployment.reconciled(ordersWith(["charge"], { leaseMs: 6_000 }));
				await advanceInSteps(clock, { steps: 59, stepMs: 1_000 });
				await flume.emit("orders", 1);
				await nextTurn();

				await advanceInSteps(clock, { steps: 7, stepMs: 1_000 });

				expect(broker.deliveries.map((msg) => msg.extensions)).toEqual([4]);
			});

			it("sends no extension for a delivery it settled before a reconciled lease reaches it", async () => {
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
					{
						leaseMs: 60_000,
					},
				);
				await flume.start();
				await flume.emit("orders", 1);
				await nextTurn();
				await deployment.reconciled(ordersWith(["charge"], { leaseMs: 6_000 }));

				await advanceInSteps(clock, { steps: 7, stepMs: 10_000 });

				expect(
					broker.deliveries.map(({ extensions, fencedExtensions }) => ({
						extensions,
						fencedExtensions,
					})),
				).toEqual([{ extensions: 0, fencedExtensions: 0 }]);
			});

			it("reports a subscription setting its record holds differently as topology drift", async () => {
				await deployment.started(
					ordersWith(["charge"], {
						retry: new RetryPolicy({ maxAttempts: 3 }),
					}),
				);
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
					{
						retry: new RetryPolicy({ maxAttempts: 7 }),
					},
				);

				await flume.start();

				expect(probe.topologyDrifts).toEqual([
					{
						topic: "orders",
						namespace: "billing",
						subscription: "charge",
						field: "maxAttempts",
						declared: 7,
						actual: 3,
					},
				]);
			});

			it("parks a failing delivery after the maximum attempts its record holds, not the ones it declares", async () => {
				await deployment.declared(
					ordersWith(["charge"], {
						retry: new RetryPolicy({ maxAttempts: 5 }),
					}),
				);
				const handler = new RecordingHandler();
				handler.shouldFail = true;
				flume.topic("orders");
				flume.on({ topic: "orders", subscription: "charge" }, handler, {
					retry: new RetryPolicy({ maxAttempts: 3 }),
				});
				await flume.start();

				await flume.emit("orders", "one");
				await broker.idle();
				await passRetryDelays(clock, broker);

				expect({
					runs: handler.events.length,
					parked: probe.parkedCalls.map(({ cause, msg }) => [
						cause,
						msg.deliveryCount,
					]),
				}).toEqual({ runs: 5, parked: [["exhausted", 5]] });
			});

			it("leaves the record entry as the earlier instance wrote it", async () => {
				await deployment.started((earlier) =>
					earlier.topic("orders", { retention: hourly }),
				);
				flume.topic("orders", { retention: daily });

				await flume.start();

				expect(server.topicEntry("orders")).toMatchObject({
					settings: { maxAgeMs: 3_600_000 },
				});
			});

			it("reports no drift once its declaration matches the record", async () => {
				await deployment.started((earlier) =>
					earlier.topic("orders", { retention: hourly }),
				);
				flume.topic("orders", { retention: hourly });

				await flume.start();

				expect(flume.status().drift).toEqual([]);
			});

			describe("when a reconcile changes the record while it runs", () => {
				it("reports no drift once a period passes after the record matches its declaration", async () => {
					await deployment.started(
						ordersWith(["charge"], { retry: { maxAttempts: 3 } }),
					);
					await startCharge(flume, 7);
					await deployment.reconciled(
						ordersWith(["charge"], { retry: { maxAttempts: 7 } }),
					);

					await elapse(clock, 60_000);

					expect(flume.status().drift).toEqual([]);
				});

				it("parks a failing delivery after the maximum attempts the reconcile wrote once a period passes", async () => {
					const handler = new RecordingHandler();
					handler.shouldFail = true;
					flume.topic("orders");
					flume.on({ topic: "orders", subscription: "charge" }, handler, {
						retry: { maxAttempts: 5 },
					});
					await flume.start();
					await deployment.reconciled(
						ordersWith(["charge"], { retry: { maxAttempts: 2 } }),
					);
					await elapse(clock, 60_000);

					await flume.emit("orders", "one");
					await broker.idle();
					await passRetryDelays(clock, broker);

					expect({
						runs: handler.events.length,
						parked: probe.parkedCalls.map(({ cause, msg }) => [
							cause,
							msg.deliveryCount,
						]),
					}).toEqual({ runs: 2, parked: [["exhausted", 2]] });
				});

				it("keeps the drift it read until a full period has passed", async () => {
					await deployment.started(
						ordersWith(["charge"], { retry: { maxAttempts: 3 } }),
					);
					await startCharge(flume, 7);
					await deployment.reconciled(
						ordersWith(["charge"], { retry: { maxAttempts: 7 } }),
					);

					await elapse(clock, 59_999);

					expect(flume.status().drift).toEqual([
						chargeAttemptsDrift({ declared: 7, actual: 3 }),
					]);
				});

				it("reports drift that appears while it runs once a period passes", async () => {
					await deployment.started(
						ordersWith(["charge"], { retry: { maxAttempts: 7 } }),
					);
					await startCharge(flume, 7);
					await deployment.reconciled(
						ordersWith(["charge"], { retry: { maxAttempts: 3 } }),
					);

					await elapse(clock, 60_000);

					expect(flume.status().drift).toEqual([
						chargeAttemptsDrift({ declared: 7, actual: 3 }),
					]);
				});

				describe("when a periodic re-read cannot read one entry", () => {
					it("reports the entry and the broker's error", async () => {
						await deployment.started(
							ordersWith(["charge"], { retry: { maxAttempts: 3 } }),
						);
						await startCharge(flume, 7);
						broker.failEntryReadsWith(new Error("connection reset"), {
							topic: "orders",
							subscription: "charge",
						});

						await elapse(clock, 60_000);

						expect(probe.topologyRereadFailures).toEqual([
							{
								topic: "orders",
								namespace: "billing",
								subscription: "charge",
								cause: {
									name: "Error",
									message: "connection reset",
									stack: expect.any(String),
								},
							},
						]);
					});

					it("keeps the drift it read for the entry", async () => {
						await deployment.started(
							ordersWith(["charge"], { retry: { maxAttempts: 3 } }),
						);
						await startCharge(flume, 7);
						broker.failEntryReadsWith(new Error("connection reset"), {
							topic: "orders",
							subscription: "charge",
						});

						await elapse(clock, 60_000);

						expect(flume.status().drift).toEqual([
							chargeAttemptsDrift({ declared: 7, actual: 3 }),
						]);
					});

					it("keeps the entry's subscription running", async () => {
						await deployment.started(
							ordersWith(["charge"], { retry: { maxAttempts: 3 } }),
						);
						const health = await startCharge(flume, 7);
						broker.failEntryReadsWith(new Error("connection reset"), {
							topic: "orders",
							subscription: "charge",
						});

						await elapse(clock, 60_000);

						expect(health.state).toEqual({ status: "running" });
					});

					it("reports the topic's entry and the broker's error", async () => {
						await deployment.started(
							ordersWith(["charge"], { retry: { maxAttempts: 3 } }),
						);
						await startCharge(flume, 7);
						await deployment.reconciled(
							ordersWith(["charge"], { retry: { maxAttempts: 7 } }),
						);
						broker.failEntryReadsWith(new Error("connection reset"), {
							topic: "orders",
						});

						await elapse(clock, 60_000);

						expect(probe.topologyRereadFailures).toEqual([
							{
								topic: "orders",
								cause: {
									name: "Error",
									message: "connection reset",
									stack: expect.any(String),
								},
							},
						]);
					});

					it("reads the other entries", async () => {
						await deployment.started(
							ordersWith(["charge"], { retry: { maxAttempts: 3 } }),
						);
						await startCharge(flume, 7);
						await deployment.reconciled(
							ordersWith(["charge"], { retry: { maxAttempts: 7 } }),
						);
						broker.failEntryReadsWith(new Error("connection reset"), {
							topic: "orders",
						});

						await elapse(clock, 60_000);

						expect(flume.status().drift).toEqual([]);
					});

					it("drops the drift of the other entries once they read clean", async () => {
						await deployment.started((earlier) => {
							earlier.topic("orders");
							earlier.on(
								{ topic: "orders", subscription: "charge" },
								new RecordingHandler(),
								{
									retry: { maxAttempts: 3 },
								},
							);
							earlier.on(
								{ topic: "orders", subscription: "refund" },
								new RecordingHandler(),
								{
									retry: { maxAttempts: 3 },
								},
							);
						});
						flume.topic("orders");
						flume.on(
							{ topic: "orders", subscription: "charge" },
							new RecordingHandler(),
							{
								retry: { maxAttempts: 7 },
							},
						);
						flume.on(
							{ topic: "orders", subscription: "refund" },
							new RecordingHandler(),
							{
								retry: { maxAttempts: 7 },
							},
						);
						await flume.start();
						const reconciler = deployment.instance();
						reconciler.topic("orders");
						reconciler.on(
							{ topic: "orders", subscription: "charge" },
							new RecordingHandler(),
							{
								retry: { maxAttempts: 3 },
							},
						);
						reconciler.on(
							{ topic: "orders", subscription: "refund" },
							new RecordingHandler(),
							{
								retry: { maxAttempts: 7 },
							},
						);
						await reconciler.declare({ reconcile: true });
						broker.failEntryReadsWith(new Error("connection reset"), {
							topic: "orders",
							subscription: "charge",
						});

						await elapse(clock, 60_000);

						expect(flume.status().drift).toEqual([
							chargeAttemptsDrift({ declared: 7, actual: 3 }),
						]);
					});
				});

				describe("when the broker refuses a periodic re-read of a subscription's entry for permission", () => {
					const refusal = new TopologyReadRefusedError(
						"permission",
						new Error("NOPERM"),
					);
					let charge: SubscriptionHealth;
					let refund: SubscriptionHealth;

					beforeEach(async () => {
						flume.topic("orders");
						charge = flume.on(
							{ topic: "orders", subscription: "charge" },
							new RecordingHandler(),
						);
						refund = flume.on(
							{ topic: "orders", subscription: "refund" },
							new RecordingHandler(),
						);
						await flume.start();
						broker.failEntryReadsWith(refusal, {
							topic: "orders",
							subscription: "charge",
						});

						await elapse(clock, 60_000);
					});

					it("ends that subscription with reason refused and the refusal", () => {
						expect(charge.state).toEqual({
							status: "terminal",
							reason: "refused",
							cause: refusal,
						});
					});

					it("leaves the other subscriptions running", () => {
						expect(refund.state).toEqual({ status: "running" });
					});

					it("reports no re-read failure for the refusal", () => {
						expect(probe.topologyRereadFailures).toEqual([]);
					});

					it("reports the end once, however many re-reads are refused after it", async () => {
						await elapse(clock, 60_000);
						await elapse(clock, 60_000);

						expect(probe.subscriptionEndings).toHaveLength(1);
					});

					it("stops the consumer of the subscription it ends", () => {
						expect(broker.isConsuming(ordersSubscription("charge"))).toBe(
							false,
						);
					});
				});

				describe("when the broker refuses a re-read of the entry of a subscription that waits for its topic", () => {
					it("creates no position for it once its topic is declared", async () => {
						flume.on(
							{ topic: "orders", subscription: "charge" },
							new RecordingHandler(),
						);
						await flume.start();
						broker.failEntryReadsWith(
							new TopologyReadRefusedError("permission"),
							{ topic: "orders", subscription: "charge" },
						);
						await elapse(clock, 60_000);
						broker.restoreEntryReads();
						await deployment.startedOwnerOf("orders");

						await elapse(clock, 60_000);

						expect(
							server.inspectPosition(ordersSubscription("charge")).kind,
						).toBe("absent");
					});
				});

				describe("when the broker refuses a periodic re-read of a topic's entry for permission", () => {
					const refusal = new TopologyReadRefusedError(
						"permission",
						new Error("NOPERM"),
					);
					let charge: SubscriptionHealth;
					let refund: SubscriptionHealth;
					let bill: SubscriptionHealth;

					beforeEach(async () => {
						flume.topic("orders");
						flume.topic("invoices");
						charge = flume.on(
							{ topic: "orders", subscription: "charge" },
							new RecordingHandler(),
						);
						refund = flume.on(
							{ topic: "orders", subscription: "refund" },
							new RecordingHandler(),
						);
						bill = flume.on(
							{ topic: "invoices", subscription: "bill" },
							new RecordingHandler(),
						);
						await flume.start();
						broker.failEntryReadsWith(refusal, { topic: "orders" });

						await elapse(clock, 60_000);
					});

					it("ends every subscription on that topic", () => {
						expect([charge.state, refund.state]).toEqual([
							{ status: "terminal", reason: "refused", cause: refusal },
							{ status: "terminal", reason: "refused", cause: refusal },
						]);
					});

					it("leaves the subscriptions of other topics running", () => {
						expect(bill.state).toEqual({ status: "running" });
					});
				});

				describe("when a periodic re-read fails before it reads any entry", () => {
					it("reports the broker's error", async () => {
						await deployment.started(
							ordersWith(["charge"], { retry: { maxAttempts: 3 } }),
						);
						await startCharge(flume, 7);
						broker.failDeclaresWith(new Error("connection reset"));

						await elapse(clock, 60_000);

						expect(probe.topologyRereadFailures).toEqual([
							{
								cause: {
									name: "Error",
									message: "connection reset",
									stack: expect.any(String),
								},
							},
						]);
					});

					it("keeps the drift it read", async () => {
						await deployment.started(
							ordersWith(["charge"], { retry: { maxAttempts: 3 } }),
						);
						await startCharge(flume, 7);
						broker.failDeclaresWith(new Error("connection reset"));

						await elapse(clock, 60_000);

						expect(flume.status().drift).toEqual([
							chargeAttemptsDrift({ declared: 7, actual: 3 }),
						]);
					});
				});

				it("tells the probe of each drift once while it lasts", async () => {
					await deployment.started(
						ordersWith(["charge"], { retry: { maxAttempts: 7 } }),
					);
					await startCharge(flume, 7);
					await deployment.reconciled(
						ordersWith(["charge"], { retry: { maxAttempts: 3 } }),
					);

					await elapse(clock, 60_000);
					await elapse(clock, 60_000);

					expect(probe.topologyDrifts).toEqual([
						chargeAttemptsDrift({ declared: 7, actual: 3 }),
					]);
				});
			});
		});
	});
});
