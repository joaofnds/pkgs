import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DEFAULT_RETENTION_AGE_MS } from "../domain/retention";
import {
	DeadlineExceededError,
	DeclarationIncompleteError,
	DeliveryMode,
	Flume,
	FlumeAlreadyStartedError,
	FlumeBusyError,
	InvalidFlumeConfigurationError,
	RegistrationClosedError,
	RollbackFailedError,
	Topic,
} from "../index";
import { anError } from "../test-support/an-error";
import { chargeEntry } from "../test-support/charge-entry";
import { Deployment } from "../test-support/deployment";
import { entryState } from "../test-support/entry-state";
import { nextTurn } from "../test-support/next-turn";
import { ordersSubscription } from "../test-support/orders-subscription";
import { ordersWith } from "../test-support/orders-with";
import { registerCharge } from "../test-support/register-charge";
import { rejectionOf } from "../test-support/rejection-of";
import { retireSubscription } from "../test-support/retire-subscription";
import { rewrittenEntry } from "../test-support/rewritten-entry";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { subscribeToOrders } from "../test-support/subscribe-to-orders";
import { topicAddress } from "../test-support/topic-address";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";

describe(Flume, () => {
	const startedAt = new Date("2026-06-18T12:00:00.000Z");
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;
	let probe: FakeProbe;
	let flume: Flume;
	let deployment: Deployment;

	beforeEach(() => {
		server = new FakeServer();
		clock = new FakeClock(startedAt);
		deployment = new Deployment(server, clock);
		probe = new FakeProbe();
		flume = deployment.instance({ probe });
		broker = server.broker(flume.instanceId);
	});

	afterEach(() => deployment.stop());

	describe("declare", () => {
		it("writes each declared topic's entry at the server time", async () => {
			flume.topic("orders");

			await flume.declare();

			expect(server.state.topicEntry("orders")).toEqual({
				version: 1,
				owner: "billing",
				declaredAt: startedAt.getTime(),
				state: "active",
				settings: {
					strategy: "untilAcknowledged",
					maxAgeMs: DEFAULT_RETENTION_AGE_MS,
					deduplicationWindowMs: 120_000,
				},
			});
		});

		it("closes the broker once declared", async () => {
			flume.topic("orders");

			await flume.declare();

			expect(flume.status().connected).toBe(false);
		});

		it("lets a later start run", async () => {
			flume.topic("orders");
			await flume.declare();

			await flume.start();

			expect(flume.status().connected).toBe(true);
		});

		it("runs again once the first declare has finished", async () => {
			flume.topic("orders");
			await flume.declare();
			rewrittenEntry(server, topicAddress("orders"), {
				settings: { maxAgeMs: 3_600_000 },
			});

			await flume.declare({ reconcile: true });

			expect(server.state.topicEntry("orders")).toMatchObject({
				settings: { maxAgeMs: DEFAULT_RETENTION_AGE_MS },
			});
		});

		it("runs again after a declare that failed", async () => {
			flume.topic("orders");
			const restore = broker.failTopologyCallsWith(
				new Error("declaration refused"),
			);
			await rejectionOf(flume.declare());
			restore();

			await flume.declare();

			expect(server.state.topicEntry("orders")).toMatchObject({
				state: "active",
			});
		});

		it("is refused once started", async () => {
			await flume.start();

			expect(await rejectionOf(flume.declare())).toBeInstanceOf(
				FlumeAlreadyStartedError,
			);
		});

		describe.each([
			["declares", {}],
			["reconciles", { reconcile: true }],
		])("when it %s a subscription whose topic nobody owns", (_, options) => {
			it("reports that the subscription waits for its topic", async () => {
				subscribeToOrders(flume, "charge");

				await flume.declare(options);

				expect(probe.subscriptionWaitingCalls).toEqual([
					{
						topic: "orders",
						namespace: "billing",
						subscription: "charge",
						delivery: DeliveryMode.Competing,
						reason: "topic-not-declared",
					},
				]);
			});
		});

		describe.each([
			["declares", {}],
			["reconciles", { reconcile: true }],
		])("when it %s a broadcast subscription", (_, options) => {
			beforeEach(async () => {
				registerCharge(flume, { delivery: DeliveryMode.Broadcast });
				await flume.declare(options);
			});

			it("writes the subscription's entry", () => {
				expect(entryState(chargeEntry(server))).toBe("active");
			});

			it("creates no position for an instance that never reads it", () => {
				expect(
					server.state.inspectPosition(
						ordersSubscription("charge", { delivery: DeliveryMode.Broadcast }),
						flume.instanceId,
					).kind,
				).toBe("absent");
			});
		});

		describe.each([
			["declares", {}],
			["reconciles", { reconcile: true }],
		])(
			"when it %s a subscription whose topic has no owner yet",
			(_, options) => {
				beforeEach(async () => {
					subscribeToOrders(flume, "charge");
					await flume.declare(options);
				});

				it("creates the subscription's position", () => {
					expect(
						server.state.inspectPosition(ordersSubscription("charge")).kind,
					).toBe("present");
				});

				it("writes the subscription's entry", () => {
					expect(entryState(chargeEntry(server))).toBe("active");
				});

				it("leaves the topic's entry to its owner", () => {
					expect(server.state.topicEntry("orders")).toBeUndefined();
				});
			},
		);

		describe("when every dial fails", () => {
			it("names the last failure as the cause once its deadline passes", async () => {
				const refused = new Error("connect ECONNREFUSED 127.0.0.1:4222");
				broker.failDialsWith(refused);
				const declaring = rejectionOf(flume.declare({ deadlineMs: 5_000 }));

				clock.advance(5_000);

				expect(await declaring).toEqual(
					anError(DeadlineExceededError, {
						operation: "declare",
						deadlineMs: 5_000,
						cause: refused,
					}),
				);
			});
		});

		describe("while a declare runs", () => {
			let declaring: Promise<unknown>;

			beforeEach(() => {
				broker.holdConnects();
				declaring = rejectionOf(flume.declare());
			});

			afterEach(async () => {
				await flume.stop();
				await declaring;
			});

			it.each([
				["declare", (flume: Flume) => flume.declare()],
				["retire", (flume: Flume) => flume.retire([{ topic: "orders" }])],
				["start", (flume: Flume) => flume.start()],
			])("refuses a %s as busy", async (_, call) => {
				expect(await rejectionOf(call(flume))).toEqual(anError(FlumeBusyError));
			});
		});

		describe("when a target cannot be declared", () => {
			const charge = ordersSubscription("charge");

			it("rejects naming a subscription whose position is gone as lost", async () => {
				await deployment.declared(ordersWith(["charge"]));
				server.state.deletePosition(charge);
				registerCharge(flume);

				expect(await rejectionOf(flume.declare())).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{ topic: "orders", subscription: "charge", reason: "lost" },
						],
					}),
				);
			});

			it("declares every other target before it rejects", async () => {
				await deployment.declared(ordersWith(["charge"]));
				server.state.deletePosition(charge);
				registerCharge(flume);
				subscribeToOrders(flume, "refund");

				await rejectionOf(flume.declare());

				expect(
					server.state.inspectPosition(ordersSubscription("refund")).kind,
				).toBe("present");
			});

			it("rejects naming a retired subscription as retired", async () => {
				await deployment.declared(ordersWith(["charge"]));
				retireSubscription(server, "charge");
				registerCharge(flume);

				expect(await rejectionOf(flume.declare())).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{ topic: "orders", subscription: "charge", reason: "retired" },
						],
					}),
				);
			});

			it("rejects naming a topic whose stream is gone, and its subscriptions, as lost", async () => {
				await deployment.declared(ordersWith(["charge"]));
				server.state.deleteTopic(new Topic("orders"));
				registerCharge(flume);

				expect(await rejectionOf(flume.declare())).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{ topic: "orders", reason: "lost" },
							{ topic: "orders", subscription: "charge", reason: "lost" },
						],
					}),
				);
			});

			it("reports the drift it found before it rejects", async () => {
				await deployment.declared(ordersWith(["charge"]));
				server.state.deletePosition(charge);
				rewrittenEntry(server, topicAddress("orders"), {
					settings: { maxAgeMs: 3_600_000 },
				});
				registerCharge(flume);

				await rejectionOf(flume.declare());

				expect(flume.status().drift).toEqual([
					expect.objectContaining({ topic: "orders", field: "maxAgeMs" }),
				]);
			});

			it("rejects a reconcile naming a topic whose stream is gone, and its subscriptions, as lost", async () => {
				await deployment.declared(ordersWith(["charge"]));
				server.state.deleteTopic(new Topic("orders"));
				registerCharge(flume);

				expect(await rejectionOf(flume.declare({ reconcile: true }))).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{ topic: "orders", reason: "lost" },
							{ topic: "orders", subscription: "charge", reason: "lost" },
						],
					}),
				);
			});

			it("rejects a reconcile naming a subscription whose position is gone as lost", async () => {
				await deployment.declared(ordersWith(["charge"]));
				server.state.deletePosition(charge);
				registerCharge(flume);

				expect(await rejectionOf(flume.declare({ reconcile: true }))).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{ topic: "orders", subscription: "charge", reason: "lost" },
						],
					}),
				);
			});

			it("records the reconciled settings of a subscription whose position is gone, for its recreation", async () => {
				await deployment.declared(ordersWith(["charge"]));
				server.state.deletePosition(charge);
				registerCharge(flume, { retry: { maxAttempts: 8 } });

				await rejectionOf(flume.declare({ reconcile: true }));

				expect(chargeEntry(server)).toMatchObject({
					settings: { maxAttempts: 8 },
				});
			});

			it("rejects a reconcile naming a topic whose entry it cannot decode", async () => {
				await deployment.declared(ordersWith(["charge"]));
				rewrittenEntry(server, topicAddress("orders"), { version: 0 });
				registerCharge(flume);

				expect(await rejectionOf(flume.declare({ reconcile: true }))).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{ topic: "orders", reason: "invalid-record" },
							{
								topic: "orders",
								subscription: "charge",
								reason: "invalid-record",
							},
						],
					}),
				);
			});

			it("reconciles the topics beside one whose entry it cannot decode", async () => {
				await deployment.declared(ordersWith([]));
				rewrittenEntry(server, topicAddress("orders"), { version: 0 });
				flume.topic("orders");
				flume.topic("invoices");

				await rejectionOf(flume.declare({ reconcile: true }));

				expect(server.state.inspectTopic(new Topic("invoices")).kind).toBe(
					"present",
				);
			});

			it("rejects a reconcile naming a first subscription on another namespace's topic whose entry it cannot decode", async () => {
				await deployment.declared(ordersWith(["charge"]));
				rewrittenEntry(server, topicAddress("orders"), { version: 0 });
				subscribeToOrders(flume, "refund");

				expect(await rejectionOf(flume.declare({ reconcile: true }))).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{
								topic: "orders",
								subscription: "refund",
								reason: "invalid-record",
							},
						],
					}),
				);
			});
		});

		describe("when the broker holds its replies", () => {
			beforeEach(() => {
				flume.topic("orders");
				broker.holdTopologyCalls();
			});

			it("rejects at its default deadline of 30 s", async () => {
				const declaring = rejectionOf(flume.declare());
				await nextTurn();

				clock.advance(30_000);

				expect(await declaring).toEqual(
					anError(DeadlineExceededError, {
						operation: "declare",
						deadlineMs: 30_000,
					}),
				);
			});

			it("closes the broker at its default deadline", async () => {
				const declaring = rejectionOf(flume.declare());
				await nextTurn();

				clock.advance(30_000);

				await declaring;

				expect(broker.connected).toBe(false);
			});

			it("keeps its deadline pending until 30 s have passed", async () => {
				const declaring = rejectionOf(flume.declare());

				clock.advance(29_999);

				expect(await settlesWithinATurn(declaring)).toBe(false);
			});

			it("rejects at the deadline set for the call", async () => {
				const declaring = rejectionOf(flume.declare({ deadlineMs: 1_000 }));
				await nextTurn();

				clock.advance(1_000);

				expect(await declaring).toEqual(
					anError(DeadlineExceededError, {
						operation: "declare",
						deadlineMs: 1_000,
					}),
				);
			});

			describe("when the caller aborts", () => {
				it("rejects with the caller's reason", async () => {
					const caller = new AbortController();
					const reason = new Error("deploy cancelled");
					const declaring = rejectionOf(
						flume.declare({ signal: caller.signal }),
					);
					await nextTurn();

					caller.abort(reason);

					expect(await declaring).toBe(reason);
				});

				it("closes the broker", async () => {
					const caller = new AbortController();
					const reason = new Error("deploy cancelled");
					const declaring = rejectionOf(
						flume.declare({ signal: caller.signal }),
					);
					await nextTurn();

					caller.abort(reason);

					await declaring;

					expect(broker.connected).toBe(false);
				});
			});

			describe("when the close it forces ends incomplete", () => {
				it("rejects with the deadline's error", async () => {
					broker.holdCloses();
					const declaring = rejectionOf(flume.declare());
					await nextTurn();

					clock.advance(30_000);

					expect(await declaring).toEqual(
						anError(DeadlineExceededError, { operation: "declare" }),
					);
				});
			});
		});

		describe("when closing the broker fails after the declaration", () => {
			const closing = new Error("close failed");
			let restoreCloses: () => void;

			beforeEach(() => {
				restoreCloses = broker.failClosesWith(closing);
			});

			afterEach(() => restoreCloses());

			it("rejects with that failure", async () => {
				expect(await rejectionOf(flume.declare())).toBe(closing);
			});
		});

		describe("when the declaration fails and closing the broker fails too", () => {
			const refused = new Error("declaration refused");
			const closing = new Error("close failed");
			let restoreCloses: () => void;

			beforeEach(() => {
				restoreCloses = broker.failClosesWith(closing);
			});

			afterEach(() => restoreCloses());

			it("rejects naming both errors", async () => {
				flume.topic("orders");
				broker.failTopologyCallsWith(refused);

				expect(await rejectionOf(flume.declare())).toEqual(
					anError(RollbackFailedError, { failure: refused, rollback: closing }),
				);
			});
		});

		describe("when its options are invalid", () => {
			it.each([0, -1, 1.5, Number.NaN, 2 ** 31])(
				"refuses a deadline of %p",
				async (deadlineMs) => {
					expect(await rejectionOf(flume.declare({ deadlineMs }))).toEqual(
						anError(InvalidFlumeConfigurationError, {
							field: "declare.deadlineMs",
						}),
					);
				},
			);

			it("refuses an option it does not know", async () => {
				const options = { deadlineMs: 1_000, recreated: [] };

				expect(await rejectionOf(flume.declare(options))).toEqual(
					anError(InvalidFlumeConfigurationError, {
						field: "declare.recreated",
					}),
				);
			});
		});

		describe("when something registers once it is called", () => {
			let declaring: Promise<void>;

			beforeEach(() => {
				declaring = flume.declare();
			});

			afterEach(() => declaring);

			it.each([
				["topic", (flume: Flume) => flume.topic("orders")],
				["subscription", (flume: Flume) => subscribeToOrders(flume, "charge")],
			])("refuses the %s", (_, register) => {
				expect(() => register(flume)).toThrow(RegistrationClosedError);
			});
		});
	});
});
