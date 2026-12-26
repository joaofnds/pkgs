import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
	DeclarationIncompleteError,
	Flume,
	InvalidDeclarationError,
	InvalidFlumeConfigurationError,
	InvalidNameError,
	Retention,
	Topic,
	TopologyMismatchError,
} from "../index";
import { anError } from "../test-support/an-error";
import { chargeEntry } from "../test-support/charge-entry";
import { Deployment } from "../test-support/deployment";
import { entryState } from "../test-support/entry-state";
import { ordersSubscription } from "../test-support/orders-subscription";
import { ordersWith } from "../test-support/orders-with";
import { registerCharge } from "../test-support/register-charge";
import { rejectionOf } from "../test-support/rejection-of";
import { retireSubscription } from "../test-support/retire-subscription";
import { retireTopic } from "../test-support/retire-topic";
import { rewrittenEntry } from "../test-support/rewritten-entry";
import { subscribeToOrders } from "../test-support/subscribe-to-orders";
import { topicAddress } from "../test-support/topic-address";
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
		describe("with recreate", () => {
			const charge = ordersSubscription("charge");

			it("creates a named subscription's lost position", async () => {
				await deployment.declared(ordersWith(["charge"]));
				server.state.deletePosition(charge);
				registerCharge(flume);

				await flume.declare({
					recreate: [{ topic: "orders", subscription: "charge" }],
				});

				expect(server.state.inspectPosition(charge)).toEqual({
					kind: "present",
					settings: [],
				});
			});

			it("lets a later start run the recreated subscription", async () => {
				await deployment.declared(ordersWith(["charge"]));
				server.state.deletePosition(charge);
				registerCharge(flume);
				await flume.declare({
					recreate: [{ topic: "orders", subscription: "charge" }],
				});
				const later = deployment.instance();
				const health = registerCharge(later);

				await later.start();

				expect(health.state.status).toBe("running");
			});

			it("writes a retired subscription's entry active again, as declared now", async () => {
				await deployment.declared(ordersWith(["charge"]));
				retireSubscription(server, "charge");
				clock.advance(60_000);
				registerCharge(flume);

				await flume.declare({
					recreate: [{ topic: "orders", subscription: "charge" }],
				});

				expect(chargeEntry(server)).toEqual(
					expect.objectContaining({
						declaredAt: startedAt.getTime() + 60_000,
						state: "active",
					}),
				);
			});

			it("lets a later start run a recreated retired subscription", async () => {
				await deployment.declared(ordersWith(["charge"]));
				retireSubscription(server, "charge");
				server.state.deletePosition(charge);
				registerCharge(flume);
				await flume.declare({
					recreate: [{ topic: "orders", subscription: "charge" }],
				});
				const later = deployment.instance();
				const health = registerCharge(later);

				await later.start();

				expect(health.state.status).toBe("running");
			});

			describe("when another writer changes a retired entry first", () => {
				it("refuses naming the subscription retired", async () => {
					await deployment.declared(ordersWith(["charge"]));
					retireSubscription(server, "charge");
					server.state.deletePosition(charge);
					server.state.loseNextEntryReplacement();
					registerCharge(flume);

					const refusal = await rejectionOf(
						flume.declare({
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(refusal).toEqual(
						anError(DeclarationIncompleteError, {
							targets: [
								{ topic: "orders", subscription: "charge", reason: "retired" },
							],
						}),
					);
				});

				it("creates no position while the entry stays retired", async () => {
					await deployment.declared(ordersWith(["charge"]));
					retireSubscription(server, "charge");
					server.state.deletePosition(charge);
					server.state.loseNextEntryReplacement();
					registerCharge(flume);

					await rejectionOf(
						flume.declare({
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(server.state.inspectPosition(charge)).toEqual({
						kind: "absent",
						lost: ["messages"],
					});
				});
			});

			describe("when the subscription it names was never declared", () => {
				it("creates the position where the subscription asks to start", async () => {
					const archive = { topic: "orders", subscription: "archive" };
					const handler = new RecordingHandler();
					const owner = await deployment.started((instance) =>
						instance.topic("orders", {
							retention: Retention.window({ maxAgeMs: 3_600_000 }),
						}),
					);
					await owner.emit("orders", "held");
					flume.on(archive, new RecordingHandler(), { from: "retained" });

					await flume.declare({ recreate: [archive] });

					const later = deployment.instance();
					later.on(archive, handler, { from: "retained" });
					await later.start();
					await server.broker(later.instanceId).idle();

					expect(handler.payloads).toEqual(["held"]);
				});
			});

			describe("when nobody owns the subscription's topic yet", () => {
				const target = { topic: "orders", subscription: "charge" };

				beforeEach(() =>
					deployment.declared((instance) =>
						subscribeToOrders(instance, "charge"),
					),
				);

				it("brings a retired subscription back", async () => {
					await deployment.instance().retire([target]);
					subscribeToOrders(flume, "charge");

					await flume.declare({ recreate: [target] });

					expect({
						entry: entryState(chargeEntry(server)),
						position: server.state.inspectPosition(charge).kind,
					}).toEqual({ entry: "active", position: "present" });
				});

				it("creates a subscription's lost position", async () => {
					server.state.deletePosition(charge);
					subscribeToOrders(flume, "charge");

					await flume.declare({ recreate: [target] });

					expect(server.state.inspectPosition(charge).kind).toBe("present");
				});
			});

			describe("when it names a topic", () => {
				const orders = new Topic("orders");

				it("creates the topic's lost stream", async () => {
					await deployment.declared(ordersWith(["charge"]));
					server.state.deleteTopic(orders);
					flume.topic("orders");

					await flume.declare({ recreate: [{ topic: "orders" }] });

					expect(server.state.inspectTopic(orders)).toEqual({
						kind: "present",
						settings: [],
					});
				});

				it("lets a later start run a subscription recreated beside it", async () => {
					await deployment.declared(ordersWith(["charge"]));
					server.state.deleteTopic(orders);
					registerCharge(flume);
					await flume.declare({
						recreate: [
							{ topic: "orders" },
							{ topic: "orders", subscription: "charge" },
						],
					});
					const later = deployment.instance();
					const health = registerCharge(later);

					await later.start();

					expect(health.state.status).toBe("running");
				});

				it("writes a retired topic's entry active again, as declared now", async () => {
					await deployment.declared(ordersWith(["charge"]));
					retireTopic(server, "orders");
					clock.advance(60_000);
					flume.topic("orders");

					await flume.declare({ recreate: [{ topic: "orders" }] });

					expect(server.state.topicEntry("orders")).toEqual(
						expect.objectContaining({
							declaredAt: startedAt.getTime() + 60_000,
							state: "active",
						}),
					);
				});

				describe("when another writer changes the topic's retired entry first", () => {
					it("names the topic as retired and creates no stream", async () => {
						await deployment.declared(ordersWith([]));
						retireTopic(server, "orders");
						server.state.deleteTopic(orders);
						server.state.loseNextEntryReplacement();
						flume.topic("orders");

						const refusal = await rejectionOf(
							flume.declare({ recreate: [{ topic: "orders" }] }),
						);

						expect({
							refusal,
							stream: server.state.inspectTopic(orders),
						}).toEqual({
							refusal: anError(DeclarationIncompleteError, {
								targets: [{ topic: "orders", reason: "retired" }],
							}),
							stream: { kind: "absent" },
						});
					});
				});

				describe("when another namespace owns the topic", () => {
					it("refuses naming recreate", async () => {
						await deployment.startedOwnerOf("orders");
						server.state.deleteTopic(orders);
						flume.topic("orders");

						const failure = await rejectionOf(
							flume.declare({ recreate: [{ topic: "orders" }] }),
						);

						expect(failure).toEqual(
							anError(InvalidDeclarationError, { field: "declare.recreate" }),
						);
					});

					it("creates no stream", async () => {
						await deployment.startedOwnerOf("orders");
						server.state.deleteTopic(orders);
						flume.topic("orders");

						await rejectionOf(
							flume.declare({ recreate: [{ topic: "orders" }] }),
						);

						expect(server.state.inspectTopic(orders)).toEqual({
							kind: "absent",
						});
					});
				});

				describe("when its recorded strategy differs from the declared one", () => {
					it("refuses with a topology mismatch naming the strategy", async () => {
						await deployment.declared(ordersWith(["charge"]));
						server.state.deleteTopic(orders);
						flume.topic("orders", {
							retention: Retention.window({ maxAgeMs: 3_600_000 }),
						});

						const failure = await rejectionOf(
							flume.declare({ recreate: [{ topic: "orders" }] }),
						);

						expect(failure).toEqual(
							anError(TopologyMismatchError, { field: "topic.retention" }),
						);
					});

					it("creates no stream", async () => {
						await deployment.declared(ordersWith(["charge"]));
						server.state.deleteTopic(orders);
						flume.topic("orders", {
							retention: Retention.window({ maxAgeMs: 3_600_000 }),
						});

						await rejectionOf(
							flume.declare({ recreate: [{ topic: "orders" }] }),
						);

						expect(server.state.inspectTopic(orders)).toEqual({
							kind: "absent",
						});
					});
				});

				describe("when the topic's entry cannot be read", () => {
					it("names the topic with the entry's reason", async () => {
						await deployment.declared(ordersWith(["charge"]));
						rewrittenEntry(server, topicAddress("orders"), { version: 99 });
						flume.topic("orders");

						const refusal = await rejectionOf(
							flume.declare({ recreate: [{ topic: "orders" }] }),
						);

						expect(refusal).toEqual(
							anError(DeclarationIncompleteError, {
								targets: [
									{ topic: "orders", reason: "unsupported-record-version" },
								],
							}),
						);
					});
				});

				describe("when this instance did not declare the topic", () => {
					it("refuses naming recreate", async () => {
						flume.topic("invoices");

						const failure = await rejectionOf(
							flume.declare({ recreate: [{ topic: "orders" }] }),
						);

						expect(failure).toEqual(
							anError(InvalidDeclarationError, { field: "declare.recreate" }),
						);
					});
				});
			});

			describe("when it names only a subscription of a lost topic", () => {
				it("names the topic and the subscription as lost", async () => {
					await deployment.declared(ordersWith(["charge"]));
					server.state.deleteTopic(new Topic("orders"));
					registerCharge(flume);

					const refusal = await rejectionOf(
						flume.declare({
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(refusal).toEqual(
						anError(DeclarationIncompleteError, {
							targets: [
								{ topic: "orders", reason: "lost" },
								{ topic: "orders", subscription: "charge", reason: "lost" },
							],
						}),
					);
				});

				it("leaves the topic's stream missing", async () => {
					await deployment.declared(ordersWith(["charge"]));
					server.state.deleteTopic(new Topic("orders"));
					registerCharge(flume);

					await rejectionOf(
						flume.declare({
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(server.state.inspectTopic(new Topic("orders"))).toEqual({
						kind: "absent",
					});
				});
			});

			describe("when it names a subscription this instance did not register", () => {
				it("refuses naming recreate", async () => {
					flume.topic("orders");

					const failure = await rejectionOf(
						flume.declare({
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(failure).toEqual(
						anError(InvalidDeclarationError, { field: "declare.recreate" }),
					);
				});

				it("declares nothing", async () => {
					flume.topic("orders");

					await rejectionOf(
						flume.declare({
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(server.state.topicEntry("orders")).toBeUndefined();
				});
			});

			describe("when a target does not say what it names", () => {
				it("refuses an undefined subscription instead of taking the topic", async () => {
					flume.topic("orders");

					const failure = await rejectionOf(
						flume.declare({
							recreate: [{ topic: "orders", subscription: undefined }],
						}),
					);

					expect(failure).toEqual(
						anError(InvalidNameError, {
							kind: "subscription",
							value: undefined,
						}),
					);
				});

				it("refuses a misspelled key instead of taking the topic", async () => {
					const misspelled = { topic: "orders", subscripton: "charge" };
					flume.topic("orders");

					const failure = await rejectionOf(
						flume.declare({ recreate: [misspelled] }),
					);

					expect(failure).toEqual(
						anError(InvalidFlumeConfigurationError, {
							field: "declare.recreate.subscripton",
						}),
					);
				});
			});

			describe("when it runs with reconcile", () => {
				it("refuses naming recreate", async () => {
					registerCharge(flume);

					const failure = await rejectionOf(
						flume.declare({
							reconcile: true,
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(failure).toEqual(
						anError(InvalidDeclarationError, { field: "declare.recreate" }),
					);
				});

				it("declares nothing", async () => {
					registerCharge(flume);

					await rejectionOf(
						flume.declare({
							reconcile: true,
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(server.state.topicEntry("orders")).toBeUndefined();
				});
			});
		});
	});
});
