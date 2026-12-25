import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { RetryPolicy } from "../adapter";
import {
	Flume,
	Retention,
	type SubscriptionHealth,
	Topic,
	TopologyReadRefusedError,
} from "../index";
import { chargeAttemptsDrift } from "../test-support/charge-attempts-drift";
import { chargeEntry } from "../test-support/charge-entry";
import { advanceInSteps } from "../test-support/clock-steps";
import { Deployment } from "../test-support/deployment";
import { elapse } from "../test-support/elapse";
import { HeldHandler } from "../test-support/held-handler";
import { nextTurn } from "../test-support/next-turn";
import { observedFailure } from "../test-support/observed-failure";
import { ordersSubscription } from "../test-support/orders-subscription";
import { ordersWith } from "../test-support/orders-with";
import { passRetryDelays } from "../test-support/pass-retry-delays";
import { registerCharge } from "../test-support/register-charge";
import { startCharge } from "../test-support/start-charge";
import { subscribeToOrders } from "../test-support/subscribe-to-orders";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { DECLARATION_REREAD_PERIOD_MS } from "./declaration-reread-period";

describe(Flume, () => {
	const SHORTEST_REREAD_MS = 48_000;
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
		let untilReleased: HeldHandler;

		beforeEach(() => {
			untilReleased = new HeldHandler();
		});

		afterEach(() => untilReleased.release());

		describe("when the broker holds resources that no entry records", () => {
			const orders = new Topic("orders");

			beforeEach(() => {
				server.state.seedTopic(orders, [
					{ field: "max_msgs", declared: -1, actual: 1_000 },
				]);
				server.state.seedPosition(ordersSubscription("charge"), []);
			});

			it("writes each resource's record entry", async () => {
				registerCharge(flume);

				await flume.start();

				expect([
					server.state.topicEntry("orders"),
					chargeEntry(server),
				]).toEqual([
					expect.objectContaining({ owner: "billing", state: "active" }),
					expect.objectContaining({ owner: "billing", state: "active" }),
				]);
			});

			it("gives the topic the settings its owner declares", async () => {
				flume.topic("orders");

				await flume.start();

				expect(server.state.inspectTopic(orders)).toEqual({
					kind: "present",
					settings: [{ field: "max_msgs", declared: -1, actual: -1 }],
				});
			});
		});

		describe("when another namespace owns the topic", () => {
			it("reports its owner as drift", async () => {
				await deployment.startedOwnerOf("orders");
				flume.topic("orders");

				await flume.start();

				expect(probe.topologyDriftCalls).toEqual([
					{
						topic: "orders",
						field: "owner",
						declared: "billing",
						actual: "orders",
					},
				]);
			});

			it("keeps the owner in its status through a reread", async () => {
				await deployment.startedOwnerOf("orders");
				flume.topic("orders");
				await flume.start();

				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				expect(flume.status().drift).toEqual([
					expect.objectContaining({ field: "owner", actual: "orders" }),
				]);
			});
		});

		describe("when the broker holds a declared topic and position under other settings", () => {
			beforeEach(async () => {
				await deployment.declared(ordersWith(["charge"]));
				server.state.seedTopic(new Topic("orders"), [
					{ field: "max_msgs", declared: -1, actual: 1_000 },
					{ field: "replicas", declared: 1, actual: 1 },
				]);
				server.state.seedPosition(ordersSubscription("charge"), [
					{ field: "ack_wait", declared: 30_000, actual: 5_000 },
				]);
			});

			it("reports each broker setting that differs as topology drift", async () => {
				registerCharge(flume);

				await flume.start();

				expect(probe.topologyDriftCalls).toEqual([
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
			it("reports a topic setting its record holds differently as topology drift", async () => {
				await deployment.started((earlier) =>
					earlier.topic("orders", { retention: hourly }),
				);
				flume.topic("orders", { retention: daily });

				await flume.start();

				expect(probe.topologyDriftCalls).toEqual([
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

			it("reports a subscription setting its record holds differently as topology drift", async () => {
				await deployment.started(
					ordersWith(["charge"], {
						retry: new RetryPolicy({ maxAttempts: 3 }),
					}),
				);
				registerCharge(flume, {
					retry: new RetryPolicy({ maxAttempts: 7 }),
				});

				await flume.start();

				expect(probe.topologyDriftCalls).toEqual([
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
				handler.fail();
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
				const written = server.state.topicEntry("orders");
				flume.topic("orders", { retention: daily });
				clock.advance(1_000);

				await flume.start();

				expect(server.state.topicEntry("orders")).toEqual(written);
			});

			it("reports no drift once its declaration matches the record", async () => {
				await deployment.started((earlier) =>
					earlier.topic("orders", { retention: hourly }),
				);
				flume.topic("orders", { retention: hourly });

				await flume.start();

				expect(flume.status().drift).toEqual([]);
			});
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

				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				expect(flume.status().drift).toEqual([]);
			});

			it("parks a failing delivery after the maximum attempts the reconcile wrote once a period passes", async () => {
				const handler = new RecordingHandler();
				handler.fail();
				flume.topic("orders");
				flume.on({ topic: "orders", subscription: "charge" }, handler, {
					retry: { maxAttempts: 5 },
				});
				await flume.start();
				await deployment.reconciled(
					ordersWith(["charge"], { retry: { maxAttempts: 2 } }),
				);
				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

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

			it("keeps the drift it read until its next re-read", async () => {
				await deployment.started(
					ordersWith(["charge"], { retry: { maxAttempts: 3 } }),
				);
				await startCharge(flume, 7);
				await deployment.reconciled(
					ordersWith(["charge"], { retry: { maxAttempts: 7 } }),
				);

				await elapse(clock, SHORTEST_REREAD_MS - 1);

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

				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				expect(flume.status().drift).toEqual([
					chargeAttemptsDrift({ declared: 7, actual: 3 }),
				]);
			});

			it("tells the probe of each drift once while it lasts", async () => {
				await deployment.started(
					ordersWith(["charge"], { retry: { maxAttempts: 7 } }),
				);
				await startCharge(flume, 7);
				await deployment.reconciled(
					ordersWith(["charge"], { retry: { maxAttempts: 3 } }),
				);

				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);
				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				expect(probe.topologyDriftCalls).toEqual([
					chargeAttemptsDrift({ declared: 7, actual: 3 }),
				]);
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
				await advanceInSteps(clock, { steps: 25, stepMs: 2_000 });
				const [held] = broker.deliveries;
				const extendedUnderOldLease = held.extensions;

				await advanceInSteps(clock, { steps: 6, stepMs: 10_000 });

				expect([extendedUnderOldLease, held.extensions]).toEqual([25, 28]);
			});

			it("sends no extension for a delivery it settled before a reconciled lease reaches it", async () => {
				registerCharge(flume, {
					leaseMs: 60_000,
				});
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

			it("extends a delivery it holds on its old schedule when a reconcile records the same lease", async () => {
				flume.topic("orders");
				flume.on({ topic: "orders", subscription: "charge" }, untilReleased, {
					leaseMs: 300_000,
					retry: { maxAttempts: 3 },
				});
				await flume.start();
				await flume.emit("orders", 1);
				await nextTurn();
				await deployment.reconciled(
					ordersWith(["charge"], {
						leaseMs: 300_000,
						retry: { maxAttempts: 7 },
					}),
				);

				await advanceInSteps(clock, { steps: 9, stepMs: 10_000 });
				const [held] = broker.deliveries;
				const beforeItsFirstExtension = held.extensions;

				await advanceInSteps(clock, { steps: 1, stepMs: 10_000 });

				expect({
					beforeItsFirstExtension,
					atAThirdOfItsLease: held.extensions,
				}).toEqual({ beforeItsFirstExtension: 0, atAThirdOfItsLease: 1 });
			});

			describe("when a re-read finds a shorter lease", () => {
				it("extends a delivery it holds at once", async () => {
					flume.topic("orders");
					flume.on({ topic: "orders", subscription: "charge" }, untilReleased, {
						leaseMs: 60_000,
					});
					await flume.start();
					await deployment.reconciled(
						ordersWith(["charge"], { leaseMs: 6_000 }),
					);
					await advanceInSteps(clock, { steps: 47, stepMs: 1_000 });
					await flume.emit("orders", 1);
					await nextTurn();

					await advanceInSteps(clock, { steps: 7, stepMs: 1_000 });

					expect(broker.deliveries.map((msg) => msg.extensions)).toEqual([4]);
				});

				it("extends it on the new lease alone from then on", async () => {
					flume.topic("orders");
					flume.on({ topic: "orders", subscription: "charge" }, untilReleased, {
						leaseMs: 60_000,
					});
					await flume.start();
					await deployment.reconciled(
						ordersWith(["charge"], { leaseMs: 6_000 }),
					);
					await advanceInSteps(clock, { steps: 47, stepMs: 1_000 });
					await flume.emit("orders", 1);
					await nextTurn();

					await advanceInSteps(clock, { steps: 27, stepMs: 1_000 });

					expect(broker.deliveries.map((msg) => msg.extensions)).toEqual([14]);
				});
			});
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

				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				expect(probe.topologyRereadFailedCalls).toEqual([
					{
						topic: "orders",
						namespace: "billing",
						subscription: "charge",
						cause: observedFailure({
							name: "Error",
							message: "connection reset",
						}),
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

				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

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

				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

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

				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				expect(probe.topologyRereadFailedCalls).toEqual([
					{
						topic: "orders",
						cause: observedFailure({
							name: "Error",
							message: "connection reset",
						}),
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

				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				expect(flume.status().drift).toEqual([]);
			});

			it("drops the drift of the other entries once they read clean", async () => {
				await deployment.started(
					ordersWith(["charge", "refund"], { retry: { maxAttempts: 3 } }),
				);
				ordersWith(["charge", "refund"], { retry: { maxAttempts: 7 } })(flume);
				await flume.start();
				await deployment.reconciled(
					ordersWith(["refund"], { retry: { maxAttempts: 7 } }),
				);
				broker.failEntryReadsWith(new Error("connection reset"), {
					topic: "orders",
					subscription: "charge",
				});

				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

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
				charge = registerCharge(flume);
				refund = subscribeToOrders(flume, "refund");
				await flume.start();
				broker.failEntryReadsWith(refusal, {
					topic: "orders",
					subscription: "charge",
				});

				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);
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
				expect(probe.topologyRereadFailedCalls).toEqual([]);
			});

			it("reports the end once, however many re-reads are refused after it", async () => {
				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);
				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				expect(probe.subscriptionEndedCalls).toHaveLength(1);
			});

			it("stops the consumer of the subscription it ends", () => {
				expect(broker.isConsuming(ordersSubscription("charge"))).toBe(false);
			});
		});

		describe("when the broker refuses a re-read of the entry of a subscription that waits for its topic", () => {
			it("does not consume for it once its topic is declared", async () => {
				subscribeToOrders(flume, "charge");
				await flume.start();
				const restore = broker.failEntryReadsWith(
					new TopologyReadRefusedError("permission"),
					{ topic: "orders", subscription: "charge" },
				);
				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);
				restore();
				await deployment.startedOwnerOf("orders");

				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);

				expect(broker.isConsuming(ordersSubscription("charge"))).toBe(false);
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
				charge = subscribeToOrders(flume, "charge");
				refund = subscribeToOrders(flume, "refund");
				bill = flume.on(
					{ topic: "invoices", subscription: "bill" },
					new RecordingHandler(),
				);
				await flume.start();
				broker.failEntryReadsWith(refusal, { topic: "orders" });

				await elapse(clock, DECLARATION_REREAD_PERIOD_MS);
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
	});
});
