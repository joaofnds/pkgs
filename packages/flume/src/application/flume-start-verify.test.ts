import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	Flume,
	PublishRejectedError,
	RetryPolicy,
	Subscription,
	type SubscriptionHealth,
	Topic,
	TopologyLostError,
} from "../index";
import { anError } from "../test-support/an-error";
import { Deployment } from "../test-support/deployment";
import { ordersSubscription } from "../test-support/orders-subscription";
import { ordersWith } from "../test-support/orders-with";
import { rejectionOf } from "../test-support/rejection-of";
import { retireSubscription } from "../test-support/retire-subscription";
import { retireTopic } from "../test-support/retire-topic";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";

describe(Flume, () => {
	const lowestJitter = 0;
	let server: FakeServer;
	let clock: FakeClock;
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
	});

	afterEach(() => deployment.stop());

	describe("start", () => {
		describe("when it verifies the declaration", () => {
			const notDeclared = {
				status: "terminal",
				reason: "not-declared",
			} as const;
			const charge = ordersSubscription("charge");

			it("starts the subscriptions a deploy step declared", async () => {
				await deployment.declared(ordersWith(["charge"]));
				flume.topic("orders");
				const health = flume.on(
					{ topic: "orders", subscription: "charge" },
					new RecordingHandler(),
				);

				await flume.start({ declare: "verify" });

				expect(health.state).toEqual({ status: "running" });
			});

			describe("when the record holds a setting differently", () => {
				beforeEach(async () => {
					await deployment.declared(
						ordersWith(["charge"], {
							retry: new RetryPolicy({ maxAttempts: 3 }),
						}),
					);
					flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
						{
							retry: new RetryPolicy({ maxAttempts: 7 }),
						},
					);

					await flume.start({ declare: "verify" });
				});

				it("reports it as drift", () => {
					expect(flume.status().drift).toEqual([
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

				it("leaves it as it was stored", () => {
					expect(
						server.subscriptionEntry({
							topic: "orders",
							namespace: "billing",
							name: "charge",
						}),
					).toEqual(
						expect.objectContaining({
							settings: expect.objectContaining({ maxAttempts: 3 }),
						}),
					);
				});
			});

			describe("when a broadcast subscription's own position is missing", () => {
				const notify = new Subscription({
					topic: new Topic("orders"),
					namespace: "billing",
					name: "notify",
					handler: new RecordingHandler(),
					retry: new RetryPolicy({ maxAttempts: 1 }),
					delivery: DeliveryMode.Broadcast,
				});
				let health: SubscriptionHealth;

				beforeEach(async () => {
					await deployment.declared((deploy) => {
						deploy.topic("orders");
						deploy.on(
							{ topic: "orders", subscription: "notify" },
							new RecordingHandler(),
							{
								delivery: DeliveryMode.Broadcast,
							},
						);
					});
					server.deletePosition(notify);
					health = flume.on(
						{ topic: "orders", subscription: "notify" },
						new RecordingHandler(),
						{
							delivery: DeliveryMode.Broadcast,
						},
					);

					await flume.start({ declare: "verify" });
				});

				it("creates it", () => {
					expect(server.inspectPosition(notify, flume.instanceId).kind).toBe(
						"present",
					);
				});

				it("starts the subscription", () => {
					expect(health.state).toEqual({ status: "running" });
				});
			});

			describe("when nothing is declared", () => {
				it("ends each subscription as not declared", async () => {
					flume.topic("orders");
					const health = flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);

					await flume.start({ declare: "verify" });

					expect(health.state).toEqual(notDeclared);
				});

				it("creates no topic, position or entry", async () => {
					flume.topic("orders");
					flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);

					await flume.start({ declare: "verify" });

					expect([
						server.inspectTopic(new Topic("orders")),
						server.inspectPosition(charge),
						server.topicEntry("orders"),
						server.subscriptionEntry({
							topic: "orders",
							namespace: "billing",
							name: "charge",
						}),
					]).toEqual([
						{ kind: "absent" },
						{ kind: "absent", lost: ["messages"] },
						undefined,
						undefined,
					]);
				});

				it("reports the end to the probe", async () => {
					flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);

					await flume.start({ declare: "verify" });

					expect(probe.subscriptionEndings).toEqual([
						expect.objectContaining({
							topic: "orders",
							subscription: "charge",
							reason: "not-declared",
						}),
					]);
				});

				it("rejects an emit to its own topic as not declared", async () => {
					flume.topic("orders");
					await flume.start({ declare: "verify" });

					expect(await rejectionOf(flume.emit("orders", "payload"))).toEqual(
						anError(PublishRejectedError, { reason: "not-declared" }),
					);
				});
			});

			describe("when one topic is missing", () => {
				it("starts the subscriptions of the declared topics", async () => {
					await deployment.declared(ordersWith(["charge"]));
					flume.topic("orders");
					flume.topic("refunds");
					const charge = flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);
					flume.on(
						{ topic: "refunds", subscription: "refund" },
						new RecordingHandler(),
					);

					await flume.start({ declare: "verify" });

					expect(charge.state).toEqual({ status: "running" });
				});

				it("ends the subscriptions of the missing topic as not declared", async () => {
					await deployment.declared(ordersWith(["charge"]));
					flume.topic("orders");
					flume.topic("refunds");
					flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);
					const refund = flume.on(
						{ topic: "refunds", subscription: "refund" },
						new RecordingHandler(),
					);

					await flume.start({ declare: "verify" });

					expect(refund.state).toEqual(notDeclared);
				});
			});

			describe("when the topic is declared and the subscription is not", () => {
				beforeEach(() =>
					deployment.declared((deploy) => deploy.topic("orders")),
				);

				it("ends the subscription as not declared", async () => {
					const health = flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);

					await flume.start({ declare: "verify" });

					expect(health.state).toEqual(notDeclared);
				});

				it("creates no position for a subscription it ends as not declared", async () => {
					flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);

					await flume.start({ declare: "verify" });

					expect(server.inspectPosition(charge)).toEqual({
						kind: "absent",
						lost: ["messages"],
					});
				});
			});

			describe("when a declared position was deleted", () => {
				it("ends the subscription as lost", async () => {
					await deployment.declared(ordersWith(["charge"]));
					server.deletePosition(charge);
					const health = flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);

					await flume.start({ declare: "verify" });

					expect(health.state).toEqual({
						status: "terminal",
						reason: "lost",
						cause: expect.any(TopologyLostError),
					});
				});
			});

			describe("when a declared topic's stream was deleted", () => {
				it("ends its subscriptions as lost", async () => {
					await deployment.declared(ordersWith(["charge"]));
					server.deleteTopic(new Topic("orders"));
					flume.topic("orders");
					const health = flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);

					await flume.start({ declare: "verify" });

					expect(health.state).toEqual({
						status: "terminal",
						reason: "lost",
						cause: expect.any(TopologyLostError),
					});
				});
			});

			describe("when the subscription's entry is retired", () => {
				it("ends the subscription as retired", async () => {
					await deployment.declared(ordersWith(["charge"]));
					retireSubscription(server, "charge");
					const health = flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);

					await flume.start({ declare: "verify" });

					expect(health.state).toEqual({
						status: "terminal",
						reason: "retired",
					});
				});
			});

			describe("when the topic's entry is retired", () => {
				it("ends its subscriptions as retired", async () => {
					await deployment.declared(ordersWith(["charge"]));
					retireTopic(server, "orders");
					flume.topic("orders");
					const health = flume.on(
						{ topic: "orders", subscription: "charge" },
						new RecordingHandler(),
					);

					await flume.start({ declare: "verify" });

					expect(health.state).toEqual({
						status: "terminal",
						reason: "retired",
					});
				});
			});
		});
	});
});
