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
import { Deployment } from "../test-support/deployment";
import { entryState } from "../test-support/entry-state";
import { nextTurn } from "../test-support/event-loop-turn";
import { ordersSubscription } from "../test-support/orders-subscription";
import { ordersWith } from "../test-support/orders-with";
import { rejectionOf } from "../test-support/rejection-of";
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
	let flume: Flume;
	let deployment: Deployment;

	beforeEach(() => {
		server = new FakeServer();
		deployment = new Deployment(server);
		clock = new FakeClock();
		flume = deployment.instance({
			clock,
			random: new FakeRandom(lowestJitter),
		});
		broker = server.broker(flume.instanceId);
	});

	afterEach(() => deployment.stop());

	describe("retire", () => {
		const charge = { topic: "orders", subscription: "charge" };

		it("writes the subscription's entry as retired and deletes its position", async () => {
			await deployment.declared(ordersWith(["charge"]), { clock });

			await flume.retire([charge]);

			expect({
				state: entryState(
					server.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "charge",
					}),
				),
				position: server.inspectPosition(ordersSubscription("charge")).kind,
			}).toEqual({ state: "retired", position: "absent" });
		});

		it("keeps the entry's settings, owner and first declaration time", async () => {
			await deployment.declared(ordersWith(["charge"]), { clock });
			const first = server.subscriptionEntry({
				topic: "orders",
				namespace: "billing",
				name: "charge",
			});

			await flume.retire([charge]);

			expect(
				server.subscriptionEntry({
					topic: "orders",
					namespace: "billing",
					name: "charge",
				}),
			).toEqual({
				...Object(first),
				state: "retired",
			});
		});

		it("ends a later start of the subscription as retired", async () => {
			await deployment.declared(ordersWith(["charge"]), { clock });
			await flume.retire([charge]);
			const later = deployment.instance();
			later.topic("orders");
			const running = later.on(
				{ topic: "orders", subscription: "charge" },
				new RecordingHandler(),
			);

			await later.start();

			expect(await running.terminal).toEqual(
				expect.objectContaining({ status: "terminal", reason: "retired" }),
			);
		});

		it("ends the subscription where it runs as retired", async () => {
			flume.topic("orders");
			const running = flume.on(
				{ topic: "orders", subscription: "charge" },
				new RecordingHandler(),
			);
			await flume.start();
			const retiring = deployment.instance();

			await retiring.retire([charge]);

			expect(await running.terminal).toEqual(
				expect.objectContaining({ status: "terminal", reason: "retired" }),
			);
		});

		it("closes the broker once retired", async () => {
			await deployment.declared(ordersWith(["charge"]), { clock });

			await flume.retire([charge]);

			expect(flume.status().connected).toBe(false);
		});

		it("lets a later start run", async () => {
			await deployment.declared(ordersWith(["charge"]), { clock });
			await flume.retire([charge]);

			await flume.start();

			expect(flume.status().connected).toBe(true);
		});

		it("refuses a declare as busy while it runs", async () => {
			broker.holdConnects();
			const retiring = rejectionOf(flume.retire([charge]));

			const refusal = await rejectionOf(flume.declare());

			expect(refusal).toEqual(anError(FlumeBusyError));

			await flume.stop();
			await retiring;
		});

		it("is refused once started", async () => {
			await flume.start();

			expect(await rejectionOf(flume.retire([charge]))).toBeInstanceOf(
				FlumeAlreadyStartedError,
			);
		});

		describe("a topic", () => {
			const orders = { topic: "orders" };

			it("writes the topic's entry as retired and deletes its stream once its subscriptions are retired", async () => {
				await deployment.declared(ordersWith(["charge"]), { clock });

				await flume.retire([charge, orders]);

				expect({
					state: entryState(server.topicEntry("orders")),
					stream: server.inspectTopic(new Topic("orders")).kind,
				}).toEqual({
					state: "retired",
					stream: "absent",
				});
			});

			it("rejects an emit to it with reason retired", async () => {
				await deployment.declared(ordersWith(["charge"]), { clock });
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
				await deployment.declared(ordersWith(["charge"]), { clock });
				server.seedIndexMember(ordersSubscription("refund"));

				await flume.retire([charge, orders]);

				expect(entryState(server.topicEntry("orders"))).toBe("retired");
			});

			describe("while a subscription of the topic is active", () => {
				it("rejects with reason active-subscriptions and changes nothing", async () => {
					await deployment.declared(ordersWith(["charge"]), { clock });

					const rejection = await rejectionOf(flume.retire([orders]));

					expect({
						rejection,
						state: entryState(server.topicEntry("orders")),
						stream: server.inspectTopic(new Topic("orders")).kind,
					}).toEqual({
						rejection: anError(RetireRejectedError, {
							reason: "active-subscriptions",
						}),
						state: "active",
						stream: "present",
					});
				});
			});

			describe("from a namespace that does not own it", () => {
				it("rejects with reason not-owner and changes nothing", async () => {
					await deployment.startedOwnerOf("orders");

					const rejection = await rejectionOf(flume.retire([orders]));

					expect({
						rejection,
						state: entryState(server.topicEntry("orders")),
						stream: server.inspectTopic(new Topic("orders")).kind,
					}).toEqual({
						rejection: anError(RetireRejectedError, { reason: "not-owner" }),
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
			});

			describe("when the stream delete fails after the tombstone", () => {
				it("leaves the entry retired", async () => {
					await deployment.declared(ordersWith(["charge"]), { clock });
					server.failTopicDeletesWith(new Error("connection reset"));

					await rejectionOf(flume.retire([charge, orders]));

					expect(entryState(server.topicEntry("orders"))).toBe("retired");
				});

				it("deletes the stream on a rerun", async () => {
					await deployment.declared(ordersWith(["charge"]), { clock });
					server.failTopicDeletesWith(new Error("connection reset"));
					await rejectionOf(flume.retire([charge, orders]));
					server.failTopicDeletesWith(undefined);
					const rerun = new Flume({
						namespace: "billing",
						broker: server.connect,
						probe: new FakeProbe(),
					});

					await rerun.retire([orders]);

					expect({
						state: entryState(server.topicEntry("orders")),
						stream: server.inspectTopic(new Topic("orders")).kind,
					}).toEqual({
						state: "retired",
						stream: "absent",
					});
				});
			});
		});

		describe("when another writer replaces the entry first", () => {
			it("reads it again and writes it as retired", async () => {
				await deployment.declared(ordersWith(["charge"]), { clock });
				server.loseNextEntryReplacement();

				await flume.retire([charge]);

				expect(
					entryState(
						server.subscriptionEntry({
							topic: "orders",
							namespace: "billing",
							name: "charge",
						}),
					),
				).toBe("retired");
			});
		});

		describe("when the position delete fails after the tombstone", () => {
			it("leaves the entry retired", async () => {
				await deployment.declared(ordersWith(["charge"]), { clock });
				server.failPositionDeletesWith(new Error("connection reset"));

				await rejectionOf(flume.retire([charge]));

				expect(
					entryState(
						server.subscriptionEntry({
							topic: "orders",
							namespace: "billing",
							name: "charge",
						}),
					),
				).toBe("retired");
			});

			it("deletes the position on a rerun", async () => {
				await deployment.declared(ordersWith(["charge"]), { clock });
				server.failPositionDeletesWith(new Error("connection reset"));
				await rejectionOf(flume.retire([charge]));
				server.failPositionDeletesWith(undefined);
				const rerun = new Flume({
					namespace: "billing",
					broker: server.connect,
					probe: new FakeProbe(),
				});

				await rerun.retire([charge]);

				expect(server.inspectPosition(ordersSubscription("charge")).kind).toBe(
					"absent",
				);
			});
		});

		describe("when the subscription has no entry", () => {
			it("rejects as not declared and deletes nothing", async () => {
				server.seedPosition(ordersSubscription("charge"), []);

				const rejection = await rejectionOf(flume.retire([charge]));

				expect({
					rejection,
					position: server.inspectPosition(ordersSubscription("charge")).kind,
				}).toEqual({
					rejection: anError(RetireRejectedError, { reason: "not-declared" }),
					position: "present",
				});
			});
		});

		describe("when the broker holds its replies", () => {
			beforeEach(async () => {
				await deployment.declared(ordersWith(["charge"]), { clock });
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

			it("rejects with the caller's reason when the caller aborts", async () => {
				const caller = new AbortController();
				const reason = new Error("deploy cancelled");
				const retiring = rejectionOf(
					flume.retire([charge], { signal: caller.signal }),
				);
				await nextTurn();

				caller.abort(reason);

				expect(await retiring).toEqual(reason);
			});

			it("closes the broker when the caller aborts", async () => {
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

		describe("when the retire fails and closing the broker fails too", () => {
			const refused = new Error("retire refused");
			const closing = new Error("close failed");

			afterEach(() => broker.failClosesWith(undefined));

			it("rejects naming both errors", async () => {
				await deployment.declared(ordersWith(["charge"]), { clock });
				broker.failTopologyCallsWith(refused);
				broker.failClosesWith(closing);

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
				await deployment.declared(ordersWith(["charge"]), { clock });

				await rejectionOf(flume.retire([charge, target]));

				expect(
					entryState(
						server.subscriptionEntry({
							topic: "orders",
							namespace: "billing",
							name: "charge",
						}),
					),
				).toBe("active");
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
		});
	});
});
