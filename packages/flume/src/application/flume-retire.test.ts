import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	DeadlineExceededError,
	Flume,
	FlumeAlreadyStartedError,
	FlumeBusyError,
	InvalidFlumeConfigurationError,
	PublishRejectedError,
	RetireRejectedError,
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
import { subscribeToOrders } from "../test-support/subscribe-to-orders";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";

describe(Flume, () => {
	let server: FakeServer;
	let clock: FakeClock;
	let broker: FakeBroker;
	let flume: Flume;
	let deployment: Deployment;

	beforeEach(() => {
		server = new FakeServer();
		clock = new FakeClock();
		deployment = new Deployment(server, clock);
		flume = deployment.instance();
		broker = server.broker(flume.instanceId);
	});

	afterEach(() => deployment.stop());

	describe("retire", () => {
		const charge = { topic: "orders", subscription: "charge" };

		it("writes the subscription's entry as retired", async () => {
			await deployment.declared(ordersWith(["charge"]));

			await flume.retire([charge]);

			expect(entryState(chargeEntry(server))).toBe("retired");
		});

		it("deletes the subscription's position", async () => {
			await deployment.declared(ordersWith(["charge"]));

			await flume.retire([charge]);

			expect(
				server.state.inspectPosition(ordersSubscription("charge")).kind,
			).toBe("absent");
		});

		it("keeps the entry's settings, owner and first declaration time", async () => {
			await deployment.declared(ordersWith(["charge"]));
			clock.advance(60_000);

			await flume.retire([charge]);

			expect(chargeEntry(server)).toEqual({
				version: 1,
				state: "retired",
				owner: "billing",
				declaredAt: 0,
				settings: {
					delivery: "competing",
					leaseMs: 30_000,
					maxAttempts: 5,
					parkingAgeMs: 14 * 86_400_000,
				},
			});
		});

		it("ends a later start of the subscription as retired", async () => {
			await deployment.declared(ordersWith(["charge"]));
			await flume.retire([charge]);
			const later = deployment.instance();
			const running = registerCharge(later);

			await later.start();

			expect(await running.ended).toEqual(
				expect.objectContaining({ status: "terminal", reason: "retired" }),
			);
		});

		it("ends the subscription where it runs as retired", async () => {
			const running = registerCharge(flume);
			await flume.start();
			const retiring = deployment.instance();

			await retiring.retire([charge]);

			expect(await running.ended).toEqual(
				expect.objectContaining({ status: "terminal", reason: "retired" }),
			);
		});

		it("closes the broker once retired", async () => {
			await deployment.declared(ordersWith(["charge"]));

			await flume.retire([charge]);

			expect(flume.status().connected).toBe(false);
		});

		it("lets a later start run", async () => {
			await deployment.declared(ordersWith(["charge"]));
			await flume.retire([charge]);

			await flume.start();

			expect(flume.status().connected).toBe(true);
		});

		describe("a topic", () => {
			const orders = { topic: "orders" };

			it("writes the topic's entry as retired once its subscriptions are", async () => {
				await deployment.declared(ordersWith(["charge"]));

				await flume.retire([charge, orders]);

				expect(entryState(server.state.topicEntry("orders"))).toBe("retired");
			});

			it("deletes the topic's stream once its subscriptions are retired", async () => {
				await deployment.declared(ordersWith(["charge"]));

				await flume.retire([charge, orders]);

				expect(server.state.inspectTopic(new Topic("orders")).kind).toBe(
					"absent",
				);
			});

			it("rejects an emit to it with reason retired", async () => {
				await deployment.declared(ordersWith(["charge"]));
				await flume.retire([charge, orders]);
				const emitter = deployment.instance();
				await emitter.start();

				const rejection = await rejectionOf(
					emitter.emit("orders", "late", { id: "late-1" }),
				);

				expect(rejection).toEqual(
					anError(PublishRejectedError, { reason: "retired" }),
				);
			});

			it("skips a subscription the index lists with no entry", async () => {
				await deployment.declared(ordersWith(["charge"]));
				server.state.seedIndexMember(ordersSubscription("refund"));

				await flume.retire([charge, orders]);

				expect(entryState(server.state.topicEntry("orders"))).toBe("retired");
			});

			describe("while a subscription of the topic is active", () => {
				it("rejects with reason active-subscriptions and changes nothing", async () => {
					await deployment.declared(ordersWith(["charge"]));

					const rejection = await rejectionOf(flume.retire([orders]));

					expect({
						rejection,
						state: entryState(server.state.topicEntry("orders")),
						stream: server.state.inspectTopic(new Topic("orders")).kind,
					}).toEqual({
						rejection: anError(RetireRejectedError, {
							reason: "active-subscriptions",
						}),
						state: "active",
						stream: "present",
					});
				});

				it("names every active subscription, those of other namespaces included", async () => {
					await deployment.declared(ordersWith(["charge", "refund"]));
					await deployment.declared(
						(instance) => subscribeToOrders(instance, "report"),
						{ namespace: "analytics" },
					);
					await flume.retire([{ topic: "orders", subscription: "refund" }]);

					const rejection = await rejectionOf(flume.retire([orders]));

					expect(rejection).toEqual(
						anError(RetireRejectedError, {
							rejection: {
								reason: "active-subscriptions",
								activeSubscriptions: [
									{
										topic: "orders",
										namespace: "billing",
										subscription: "charge",
									},
									{
										topic: "orders",
										namespace: "analytics",
										subscription: "report",
									},
								],
							},
						}),
					);
				});
			});

			describe("from a namespace that does not own it", () => {
				it("rejects with reason not-owner and changes nothing", async () => {
					await deployment.startedOwnerOf("orders");

					const rejection = await rejectionOf(flume.retire([orders]));

					expect({
						rejection,
						state: entryState(server.state.topicEntry("orders")),
						stream: server.state.inspectTopic(new Topic("orders")).kind,
					}).toEqual({
						rejection: anError(RetireRejectedError, {
							rejection: { reason: "not-owner", owner: "orders" },
						}),
						state: "active",
						stream: "present",
					});
				});
			});

			describe("with no entry", () => {
				it("rejects with reason not-declared", async () => {
					const rejection = await rejectionOf(flume.retire([orders]));

					expect(rejection).toEqual(
						anError(RetireRejectedError, { reason: "not-declared" }),
					);
				});

				it("deletes the stream a subscription created ahead, once that one is retired", async () => {
					await deployment.declared((instance) =>
						subscribeToOrders(instance, "charge"),
					);

					await flume.retire([charge, orders]);

					expect(server.state.inspectTopic(new Topic("orders")).kind).toBe(
						"absent",
					);
				});
			});

			describe("when the stream delete fails after the tombstone", () => {
				it("leaves the entry retired", async () => {
					await deployment.declared(ordersWith(["charge"]));
					server.state.failTopicDeletesWith(new Error("connection reset"));

					await rejectionOf(flume.retire([charge, orders]));

					expect(entryState(server.state.topicEntry("orders"))).toBe("retired");
				});

				it("deletes the stream on a rerun", async () => {
					await deployment.declared(ordersWith(["charge"]));
					const restore = server.state.failTopicDeletesWith(
						new Error("connection reset"),
					);
					await rejectionOf(flume.retire([charge, orders]));
					restore();
					const rerun = deployment.instance();

					await rerun.retire([orders]);

					expect({
						state: entryState(server.state.topicEntry("orders")),
						stream: server.state.inspectTopic(new Topic("orders")).kind,
					}).toEqual({
						state: "retired",
						stream: "absent",
					});
				});
			});
		});

		describe("when another writer replaces the entry first", () => {
			it("reads it again and writes it as retired", async () => {
				await deployment.declared(ordersWith(["charge"]));
				server.state.loseNextEntryReplacement();

				await flume.retire([charge]);

				expect(entryState(chargeEntry(server))).toBe("retired");
			});
		});

		describe("when the position delete fails after the tombstone", () => {
			it("leaves the entry retired", async () => {
				await deployment.declared(ordersWith(["charge"]));
				server.state.failPositionDeletesWith(new Error("connection reset"));

				await rejectionOf(flume.retire([charge]));

				expect(entryState(chargeEntry(server))).toBe("retired");
			});

			it("deletes the position on a rerun", async () => {
				await deployment.declared(ordersWith(["charge"]));
				const restore = server.state.failPositionDeletesWith(
					new Error("connection reset"),
				);
				await rejectionOf(flume.retire([charge]));
				restore();
				const rerun = deployment.instance();

				await rerun.retire([charge]);

				expect(
					server.state.inspectPosition(ordersSubscription("charge")).kind,
				).toBe("absent");
			});
		});

		describe("when the subscription has no entry", () => {
			it("rejects as not declared and deletes nothing", async () => {
				server.state.seedPosition(ordersSubscription("charge"), []);

				const rejection = await rejectionOf(flume.retire([charge]));

				expect({
					rejection,
					position: server.state.inspectPosition(ordersSubscription("charge"))
						.kind,
				}).toEqual({
					rejection: anError(RetireRejectedError, {
						reason: "not-declared",
						target: charge,
					}),
					position: "present",
				});
			});
		});

		describe("when the broker holds its replies", () => {
			beforeEach(async () => {
				await deployment.declared(ordersWith(["charge"]));
				broker.holdTopologyCalls();
			});

			it("rejects at its default deadline of 30 s", async () => {
				const retiring = rejectionOf(flume.retire([charge]));
				await nextTurn();

				clock.advance(30_000);

				expect(await retiring).toEqual(
					anError(DeadlineExceededError, {
						operation: "retire",
						deadlineMs: 30_000,
					}),
				);
			});

			it("closes the broker at its default deadline", async () => {
				const retiring = rejectionOf(flume.retire([charge]));
				await nextTurn();

				clock.advance(30_000);
				await retiring;

				expect(broker.connected).toBe(false);
			});

			it("rejects at the deadline set for the call", async () => {
				const retiring = rejectionOf(
					flume.retire([charge], { deadlineMs: 1_000 }),
				);
				await nextTurn();

				clock.advance(1_000);

				expect(await retiring).toEqual(
					anError(DeadlineExceededError, {
						operation: "retire",
						deadlineMs: 1_000,
					}),
				);
			});

			describe("when the caller aborts", () => {
				it("rejects with the caller's reason", async () => {
					const caller = new AbortController();
					const reason = new Error("deploy cancelled");
					const retiring = rejectionOf(
						flume.retire([charge], { signal: caller.signal }),
					);
					await nextTurn();

					caller.abort(reason);

					expect(await retiring).toBe(reason);
				});

				it("closes the broker", async () => {
					const caller = new AbortController();
					const reason = new Error("deploy cancelled");
					const retiring = rejectionOf(
						flume.retire([charge], { signal: caller.signal }),
					);
					await nextTurn();

					caller.abort(reason);
					await retiring;

					expect(broker.connected).toBe(false);
				});
			});
		});

		describe("when the retire fails and closing the broker fails too", () => {
			const refused = new Error("retire refused");
			const closing = new Error("close failed");
			let restoreCloses: () => void;

			beforeEach(async () => {
				await deployment.declared(ordersWith(["charge"]));
				restoreCloses = broker.failClosesWith(closing);
			});

			afterEach(() => restoreCloses());

			it("rejects naming both errors", async () => {
				broker.failTopologyCallsWith(refused);

				expect(await rejectionOf(flume.retire([charge]))).toEqual(
					anError(RollbackFailedError, { failure: refused, rollback: closing }),
				);
			});
		});

		describe("when a target does not say what it names", () => {
			const target = { topic: "orders", subscription: undefined };

			it("refuses an undefined subscription instead of taking the topic", async () => {
				expect(await rejectionOf(flume.retire([target]))).toEqual(
					anError(InvalidFlumeConfigurationError, {
						field: "retire.targets.subscription",
					}),
				);
			});

			it("refuses a misspelled key instead of taking the topic", async () => {
				const misspelled = { topic: "orders", subscripton: "charge" };

				expect(await rejectionOf(flume.retire([misspelled]))).toEqual(
					anError(InvalidFlumeConfigurationError, {
						field: "retire.targets.subscripton",
					}),
				);
			});

			it("retires none of the targets", async () => {
				await deployment.declared(ordersWith(["charge"]));

				await rejectionOf(flume.retire([charge, target]));

				expect(entryState(chargeEntry(server))).toBe("active");
			});
		});

		describe("when its options are invalid", () => {
			it.each([0, -1, 1.5, Number.NaN, 2 ** 31])(
				"refuses a deadline of %p",
				async (deadlineMs) => {
					expect(
						await rejectionOf(flume.retire([charge], { deadlineMs })),
					).toEqual(
						anError(InvalidFlumeConfigurationError, {
							field: "retire.deadlineMs",
						}),
					);
				},
			);

			it("refuses an option it does not know", async () => {
				const options = { deadlineMs: 1_000, force: true };

				expect(await rejectionOf(flume.retire([charge], options))).toEqual(
					anError(InvalidFlumeConfigurationError, { field: "retire.force" }),
				);
			});
		});

		describe("when a declare comes while it runs", () => {
			it("refuses it as busy", async () => {
				broker.holdConnects();
				const retiring = rejectionOf(flume.retire([charge]));

				const refusal = await rejectionOf(flume.declare());
				await flume.stop();
				await retiring;

				expect(refusal).toEqual(anError(FlumeBusyError));
			});
		});

		describe("when it has started", () => {
			it("is refused", async () => {
				await flume.start();

				expect(await rejectionOf(flume.retire([charge]))).toBeInstanceOf(
					FlumeAlreadyStartedError,
				);
			});
		});
	});
});
