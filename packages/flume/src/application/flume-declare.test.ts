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
	RetryPolicy,
	RollbackFailedError,
	Topic,
} from "../index";
import { anError } from "../test-support/an-error";
import { Deployment } from "../test-support/deployment";
import { nextTurn, settlesWithinATurn } from "../test-support/event-loop-turn";
import { ordersSubscription } from "../test-support/orders-subscription";
import { ordersWith } from "../test-support/orders-with";
import { rejectionOf } from "../test-support/rejection-of";
import { retireSubscription } from "../test-support/retire-subscription";
import { rewrittenEntry } from "../test-support/rewritten-entry";
import { topicAddress } from "../test-support/topic-address";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";

describe(Flume, () => {
	const startedAt = new Date("2026-06-18T12:00:00.000Z");
	const lowestJitter = 0;
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;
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
		broker = server.broker(flume.instanceId);
	});

	afterEach(() => deployment.stop());

	describe("declare", () => {
		it("writes each declared topic's entry at the server time", async () => {
			flume.topic("orders");

			await flume.declare();

			expect(server.topicEntry("orders")).toEqual({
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

		it.each([
			["declares", {}],
			["reconciles", { reconcile: true }],
		])(
			"writes a broadcast subscription's entry when it %s, and creates no position for an instance that never reads it",
			async (_, options) => {
				const refreshCache = ordersSubscription("refresh-cache", {
					delivery: DeliveryMode.Broadcast,
				});
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "refresh-cache" },
					new RecordingHandler(),
					{
						delivery: DeliveryMode.Broadcast,
					},
				);

				await flume.declare(options);

				expect({
					entry: server.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "refresh-cache",
					}),
					position: server.inspectPosition(refreshCache).kind,
				}).toEqual({
					entry: expect.objectContaining({ state: "active" }),
					position: "absent",
				});
			},
		);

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

			expect(server.topicEntry("orders")).toMatchObject({
				settings: { maxAgeMs: DEFAULT_RETENTION_AGE_MS },
			});
		});

		it("runs again after a declare that failed", async () => {
			flume.topic("orders");
			broker.failTopologyCallsWith(new Error("declaration refused"));
			await rejectionOf(flume.declare());
			broker.restoreTopologyCalls();

			await flume.declare();

			expect(server.topicEntry("orders")).toMatchObject({ state: "active" });
		});

		it("is refused once started", async () => {
			await flume.start();

			expect(await rejectionOf(flume.declare())).toBeInstanceOf(
				FlumeAlreadyStartedError,
			);
		});

		it.each([
			["topic", (flume: Flume) => flume.topic("orders")],
			[
				"subscription",
				(flume: Flume) =>
					flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					),
			],
		])("refuses a %s registered once it is called", async (_, register) => {
			const declaring = flume.declare();

			expect(() => register(flume)).toThrow(RegistrationClosedError);

			await declaring;
		});

		describe("while a declare runs", () => {
			beforeEach(() => broker.holdConnects());

			it.each([
				["declare", (flume: Flume) => flume.declare()],
				["retire", (flume: Flume) => flume.retire([{ topic: "orders" }])],
				["start", (flume: Flume) => flume.start()],
			])("refuses a %s as busy", async (_, call) => {
				const declaring = rejectionOf(flume.declare());

				const refusal = await rejectionOf(call(flume));

				expect(refusal).toEqual(anError(FlumeBusyError));

				await flume.stop();
				await declaring;
			});
		});

		describe("when a target cannot be declared", () => {
			const charge = ordersSubscription("charge");

			it("rejects naming a subscription whose position is gone as lost", async () => {
				await deployment.declared(ordersWith(["charge"]), { clock });
				server.deletePosition(charge);
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);

				expect(await rejectionOf(flume.declare())).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{ topic: "orders", subscription: "charge", reason: "lost" },
						],
					}),
				);
			});

			it("declares every other target before it rejects", async () => {
				await deployment.declared(ordersWith(["charge"]), { clock });
				server.deletePosition(charge);
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);
				flume.on(
					{ topic: "orders", subscription: "refund" },
					new RecordingHandler(),
				);

				await rejectionOf(flume.declare());

				expect(server.inspectPosition(ordersSubscription("refund")).kind).toBe(
					"present",
				);
			});

			it("rejects naming a retired subscription as retired", async () => {
				await deployment.declared(ordersWith(["charge"]), { clock });
				retireSubscription(server, "charge");
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);

				expect(await rejectionOf(flume.declare())).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{ topic: "orders", subscription: "charge", reason: "retired" },
						],
					}),
				);
			});

			it("rejects naming a subscription whose topic no namespace has declared as not declared", async () => {
				flume.on(
					{ topic: "payments", subscription: "charge" },
					new RecordingHandler(),
				);

				expect(await rejectionOf(flume.declare())).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{
								topic: "payments",
								subscription: "charge",
								reason: "not-declared",
							},
						],
					}),
				);
			});

			it("rejects naming a topic whose stream is gone, and its subscriptions, as lost", async () => {
				await deployment.declared(ordersWith(["charge"]), { clock });
				server.deleteTopic(new Topic("orders"));
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);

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
				await deployment.declared(ordersWith(["charge"]), { clock });
				server.deletePosition(charge);
				rewrittenEntry(server, topicAddress("orders"), {
					settings: { maxAgeMs: 3_600_000 },
				});
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);

				await rejectionOf(flume.declare());

				expect(flume.status().drift).toEqual([
					expect.objectContaining({ topic: "orders", field: "maxAgeMs" }),
				]);
			});

			it("rejects a reconcile naming a topic whose stream is gone, and its subscriptions, as lost", async () => {
				await deployment.declared(ordersWith(["charge"]), { clock });
				server.deleteTopic(new Topic("orders"));
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);

				expect(await rejectionOf(flume.declare({ reconcile: true }))).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{ topic: "orders", reason: "lost" },
							{ topic: "orders", subscription: "charge", reason: "lost" },
						],
					}),
				);
			});

			it("rejects a reconcile naming a subscription whose position is gone as lost, leaving its entry as it was", async () => {
				await deployment.declared(ordersWith(["charge"]), { clock });
				server.deletePosition(charge);
				const names = { topic: "orders", namespace: "billing", name: "charge" };
				const recorded = server.subscriptionEntry(names);
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
					{
						retry: new RetryPolicy({ maxAttempts: 8 }),
					},
				);

				const failure = await rejectionOf(flume.declare({ reconcile: true }));

				expect({ failure, entry: server.subscriptionEntry(names) }).toEqual({
					failure: anError(DeclarationIncompleteError, {
						targets: [
							{ topic: "orders", subscription: "charge", reason: "lost" },
						],
					}),
					entry: recorded,
				});
			});

			it("rejects a reconcile naming a topic whose entry it cannot decode, and reconciles the others", async () => {
				await deployment.declared(ordersWith(["charge"]), { clock });
				rewrittenEntry(server, topicAddress("orders"), { version: 0 });
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);
				flume.topic("invoices");

				const failure = await rejectionOf(flume.declare({ reconcile: true }));

				expect({
					failure,
					invoices: server.inspectTopic(new Topic("invoices")).kind,
				}).toEqual({
					failure: anError(DeclarationIncompleteError, {
						targets: [
							{ topic: "orders", reason: "invalid-record" },
							{
								topic: "orders",
								subscription: "charge",
								reason: "invalid-record",
							},
						],
					}),
					invoices: "present",
				});
			});

			it("rejects a reconcile naming a first subscription on another namespace's topic whose entry it cannot decode", async () => {
				await deployment.declared(ordersWith(["charge"]), { clock });
				rewrittenEntry(server, topicAddress("orders"), { version: 0 });
				flume.on(
					{ topic: "orders", subscription: "refund" },
					new RecordingHandler(),
				);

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

			it("rejects a reconcile naming a subscription it cannot create", async () => {
				flume.on(
					{ topic: "payments", subscription: "charge" },
					new RecordingHandler(),
				);

				expect(await rejectionOf(flume.declare({ reconcile: true }))).toEqual(
					anError(DeclarationIncompleteError, {
						targets: [
							{
								topic: "payments",
								subscription: "charge",
								reason: "not-declared",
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

			it("rejects with the caller's reason when the caller aborts", async () => {
				const caller = new AbortController();
				const reason = new Error("deploy cancelled");
				const declaring = rejectionOf(flume.declare({ signal: caller.signal }));
				await nextTurn();

				caller.abort(reason);

				expect(await declaring).toEqual(reason);
			});

			it("closes the broker when the caller aborts", async () => {
				const caller = new AbortController();
				const reason = new Error("deploy cancelled");
				const declaring = rejectionOf(flume.declare({ signal: caller.signal }));
				await nextTurn();

				caller.abort(reason);

				await declaring;

				expect(broker.connected).toBe(false);
			});

			it("rejects with the deadline's error when the close it forces ends incomplete", async () => {
				broker.holdCloses();
				const declaring = rejectionOf(flume.declare());
				await nextTurn();

				clock.advance(30_000);

				expect(await declaring).toEqual(
					anError(DeadlineExceededError, { operation: "declare" }),
				);
			});
		});

		describe("when the declaration fails and closing the broker fails too", () => {
			const refused = new Error("declaration refused");
			const closing = new Error("close failed");

			afterEach(() => broker.failClosesWith(undefined));

			it("rejects naming both errors", async () => {
				flume.topic("orders");
				broker.failTopologyCallsWith(refused);
				broker.failClosesWith(closing);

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
		});
	});
});
