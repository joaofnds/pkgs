import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	DeclarationIncompleteError,
	Flume,
	InvalidDeclarationError,
	InvalidFlumeConfigurationError,
	Retention,
	Topic,
	TopologyMismatchError,
} from "../index";
import { anError } from "../test-support/an-error";
import { Deployment } from "../test-support/deployment";
import { ordersSubscription } from "../test-support/orders-subscription";
import { ordersWith } from "../test-support/orders-with";
import { rejectionOf } from "../test-support/rejection-of";
import { retireSubscription } from "../test-support/retire-subscription";
import { retireTopic } from "../test-support/retire-topic";
import { rewrittenEntry } from "../test-support/rewritten-entry";
import { topicAddress } from "../test-support/topic-address";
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
		describe("with recreate", () => {
			const charge = ordersSubscription("charge");

			it("creates a named subscription's lost position", async () => {
				await deployment.declared(ordersWith(["charge"]));
				server.deletePosition(charge);
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);

				await flume.declare({
					recreate: [{ topic: "orders", subscription: "charge" }],
				});

				expect(server.inspectPosition(charge)).toEqual({
					kind: "present",
					settings: [],
				});
			});

			it("lets a later start run the recreated subscription", async () => {
				await deployment.declared(ordersWith(["charge"]));
				server.deletePosition(charge);
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);
				await flume.declare({
					recreate: [{ topic: "orders", subscription: "charge" }],
				});
				const later = deployment.instance();
				later.topic("orders");
				const health = later.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);

				await later.start();

				expect(health.state.status).toBe("running");
			});

			it("writes a retired subscription's entry active again", async () => {
				await deployment.declared(ordersWith(["charge"]));
				retireSubscription(server, "charge");
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);

				await flume.declare({
					recreate: [{ topic: "orders", subscription: "charge" }],
				});

				expect(
					server.subscriptionEntry({
						topic: "orders",
						namespace: "billing",
						name: "charge",
					}),
				).toEqual(
					expect.objectContaining({
						declaredAt: startedAt.getTime(),
						state: "active",
					}),
				);
			});

			it("lets a later start run a recreated retired subscription", async () => {
				await deployment.declared(ordersWith(["charge"]));
				retireSubscription(server, "charge");
				server.deletePosition(charge);
				flume.topic("orders");
				flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);
				await flume.declare({
					recreate: [{ topic: "orders", subscription: "charge" }],
				});
				const later = deployment.instance();
				later.topic("orders");
				const health = later.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);

				await later.start();

				expect(health.state.status).toBe("running");
			});

			describe("when another writer changes a retired entry first", () => {
				it("refuses naming the subscription retired", async () => {
					await deployment.declared(ordersWith(["charge"]));
					retireSubscription(server, "charge");
					server.deletePosition(charge);
					server.loseNextEntryReplacement();
					flume.topic("orders");
					flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);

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
					server.deletePosition(charge);
					server.loseNextEntryReplacement();
					flume.topic("orders");
					flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);

					await rejectionOf(
						flume.declare({
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(server.inspectPosition(charge)).toEqual({
						kind: "absent",
						lost: ["messages"],
					});
				});
			});

			describe("when it names a topic", () => {
				const orders = new Topic("orders");

				it("creates the topic's lost stream", async () => {
					await deployment.declared(ordersWith(["charge"]));
					server.deleteTopic(orders);
					flume.topic("orders");

					await flume.declare({ recreate: [{ topic: "orders" }] });

					expect(server.inspectTopic(orders)).toEqual({
						kind: "present",
						settings: [],
					});
				});

				it("lets a later start run a subscription recreated beside it", async () => {
					await deployment.declared(ordersWith(["charge"]));
					server.deleteTopic(orders);
					flume.topic("orders");
					flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);
					await flume.declare({
						recreate: [
							{ topic: "orders" },
							{ topic: "orders", subscription: "charge" },
						],
					});
					const later = deployment.instance();
					later.topic("orders");
					const health = later.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);

					await later.start();

					expect(health.state.status).toBe("running");
				});

				it("writes a retired topic's entry active again", async () => {
					await deployment.declared(ordersWith(["charge"]));
					retireTopic(server, "orders");
					flume.topic("orders");

					await flume.declare({ recreate: [{ topic: "orders" }] });

					expect(server.topicEntry("orders")).toEqual(
						expect.objectContaining({
							declaredAt: startedAt.getTime(),
							state: "active",
						}),
					);
				});

				describe("when another namespace owns the topic", () => {
					it("refuses naming recreate", async () => {
						await deployment.startedOwnerOf("orders");
						server.deleteTopic(orders);
						flume.topic("orders");

						const failure = await rejectionOf(
							flume.declare({ recreate: [{ topic: "orders" }] }),
						);

						expect(failure).toEqual(
							anError(InvalidDeclarationError, { field: "recreate" }),
						);
					});

					it("creates no stream when it refuses", async () => {
						await deployment.startedOwnerOf("orders");
						server.deleteTopic(orders);
						flume.topic("orders");

						await rejectionOf(
							flume.declare({ recreate: [{ topic: "orders" }] }),
						);

						expect(server.inspectTopic(orders)).toEqual({ kind: "absent" });
					});
				});

				describe("when its recorded strategy differs from the declared one", () => {
					it("refuses with a topology mismatch naming the strategy", async () => {
						await deployment.declared(ordersWith(["charge"]));
						server.deleteTopic(orders);
						flume.topic("orders", {
							retention: Retention.window({ maxAgeMs: 3_600_000 }),
						});

						const failure = await rejectionOf(
							flume.declare({ recreate: [{ topic: "orders" }] }),
						);

						expect(failure).toEqual(
							anError(TopologyMismatchError, { field: "strategy" }),
						);
					});

					it("creates no stream when the strategy differs", async () => {
						await deployment.declared(ordersWith(["charge"]));
						server.deleteTopic(orders);
						flume.topic("orders", {
							retention: Retention.window({ maxAgeMs: 3_600_000 }),
						});

						await rejectionOf(
							flume.declare({ recreate: [{ topic: "orders" }] }),
						);

						expect(server.inspectTopic(orders)).toEqual({ kind: "absent" });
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
							anError(InvalidDeclarationError, { field: "recreate" }),
						);
					});
				});
			});

			describe("when it names only a subscription of a lost topic", () => {
				it("names the topic and the subscription as lost", async () => {
					await deployment.declared(ordersWith(["charge"]));
					server.deleteTopic(new Topic("orders"));
					flume.topic("orders");
					flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);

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
					server.deleteTopic(new Topic("orders"));
					flume.topic("orders");
					flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);

					await rejectionOf(
						flume.declare({
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(server.inspectTopic(new Topic("orders"))).toEqual({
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
						anError(InvalidDeclarationError, { field: "recreate" }),
					);
				});

				it("declares nothing", async () => {
					flume.topic("orders");

					await rejectionOf(
						flume.declare({
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(server.topicEntry("orders")).toBeUndefined();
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
						anError(InvalidFlumeConfigurationError, {
							field: "declare.recreate.subscription",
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
					flume.topic("orders");
					flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);

					const failure = await rejectionOf(
						flume.declare({
							reconcile: true,
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(failure).toEqual(
						anError(InvalidDeclarationError, { field: "recreate" }),
					);
				});

				it("declares nothing", async () => {
					flume.topic("orders");
					flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);

					await rejectionOf(
						flume.declare({
							reconcile: true,
							recreate: [{ topic: "orders", subscription: "charge" }],
						}),
					);

					expect(server.topicEntry("orders")).toBeUndefined();
				});
			});
		});
	});
});
