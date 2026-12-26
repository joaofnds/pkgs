import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
	DeliveryMode,
	Flume,
	InvalidDeclarationError,
	InvalidFlumeConfigurationError,
	InvalidNameError,
	Retention,
} from "../index";
import { anError } from "../test-support/an-error";
import { chargeEntry } from "../test-support/charge-entry";
import { Deployment } from "../test-support/deployment";
import { HeldHandler } from "../test-support/held-handler";
import { nextTurn } from "../test-support/next-turn";
import { registerCharge } from "../test-support/register-charge";
import { subscribeToOrders } from "../test-support/subscribe-to-orders";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";

describe(Flume, () => {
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

	describe("topic", () => {
		it("records the deduplication window it declares in the topic's entry", async () => {
			flume.topic("orders", { deduplicationWindowMs: 300_000 });

			await flume.declare();

			expect(server.state.topicEntry("orders")).toMatchObject({
				settings: { deduplicationWindowMs: 300_000 },
			});
		});

		it("records the maxBytes it declares in the topic's entry", async () => {
			flume.topic("orders", {
				retention: Retention.window({ maxAgeMs: 3_600_000, maxBytes: 1_024 }),
			});

			await flume.declare();

			expect(server.state.topicEntry("orders")).toMatchObject({
				settings: { maxBytes: 1_024 },
			});
		});

		describe("when the broker cannot cap a topic's bytes", () => {
			let uncapped: Flume;

			beforeEach(() => {
				uncapped = deployment.instance({
					broker: new FakeServer({ capsTopicBytes: false }).connect,
				});
			});

			it("takes a topic declared without maxBytes", () => {
				const retention = Retention.window({ maxAgeMs: 3_600_000 });

				expect(() => uncapped.topic("orders", { retention })).not.toThrow();
			});

			it("refuses a topic declared with maxBytes", () => {
				const retention = Retention.window({
					maxAgeMs: 3_600_000,
					maxBytes: 1_024,
				});

				expect(() => uncapped.topic("orders", { retention })).toThrow(
					anError(InvalidDeclarationError, { field: "retention.maxBytes" }),
				);
			});
		});

		describe("when the topic is declared already", () => {
			it("refuses a second declaration", () => {
				flume.topic("orders");

				expect(() => flume.topic("orders")).toThrow(
					anError(InvalidDeclarationError, { field: "topic" }),
				);
			});
		});

		describe("when its name is ill-formed", () => {
			it("refuses it", () => {
				expect(() => flume.topic("Orders")).toThrow(
					anError(InvalidNameError, { kind: "topic", value: "Orders" }),
				);
			});
		});

		describe("when its deduplication window is longer than its age", () => {
			it("refuses it", () => {
				expect(() =>
					flume.topic("orders", {
						retention: Retention.window({ maxAgeMs: 60_000 }),
						deduplicationWindowMs: 60_001,
					}),
				).toThrow(
					anError(InvalidDeclarationError, {
						field: "topic.deduplicationWindowMs",
					}),
				);
			});
		});
	});

	describe("on", () => {
		it("takes its attempts as a plain value", async () => {
			const handler = new RecordingHandler();
			handler.fail();
			flume.topic("orders");
			flume.on({ topic: "orders", subscription: "charge" }, handler, {
				retry: { maxAttempts: 1 },
			});
			await flume.start();

			await flume.emit("orders", { orderId: "o-1" });
			await broker.idle();

			expect(probe.parkedCalls.map((call) => call.cause)).toEqual([
				"exhausted",
			]);
		});

		it("takes its delivery mode as a plain value", async () => {
			registerCharge(flume, { delivery: "broadcast" });

			await flume.declare();

			expect(chargeEntry(server)).toMatchObject({
				settings: { delivery: "broadcast" },
			});
		});

		it("runs each instance in one process up to its own slots of one subscription", async () => {
			const oneSlot = new HeldHandler();
			const threeSlots = new HeldHandler();
			flume.topic("orders");
			flume.on({ topic: "orders", subscription: "charge" }, oneSlot, {
				slots: 1,
			});
			await flume.start();
			const other = deployment.instance();
			other.on({ topic: "orders", subscription: "charge" }, threeSlots, {
				slots: 3,
			});
			await other.start();

			await Promise.all(
				[1, 2, 3, 4, 5].map((order) => flume.emit("orders", order)),
			);
			await nextTurn();
			const running = [oneSlot.runs, threeSlots.runs];
			oneSlot.release();
			threeSlots.release();

			expect(running).toEqual([1, 3]);
		});

		describe("when given a retry option it does not know", () => {
			it("refuses it", () => {
				const retry = { maxAttempts: 5, delayMs: 100 };

				expect(() => subscribeToOrders(flume, "charge", { retry })).toThrow(
					anError(InvalidDeclarationError, {
						field: "subscription.retry.delayMs",
					}),
				);
			});
		});

		describe("when a subscription with its identity is registered", () => {
			it("rejects a second one, naming it", () => {
				flume.on(
					{ topic: "user.created", subscription: "send-welcome" },
					new RecordingHandler(),
				);

				expect(() =>
					flume.on(
						{ topic: "user.created", subscription: "send-welcome" },
						new RecordingHandler(),
					),
				).toThrow(
					anError(InvalidDeclarationError, {
						field: "on.target",
						requirement:
							'registered once per instance, and subscription "send-welcome" on topic "user.created" already is',
					}),
				);
			});

			it("rejects a second one with another delivery mode", () => {
				flume.on(
					{ topic: "user.created", subscription: "send-welcome" },
					new RecordingHandler(),
				);

				expect(() =>
					flume.on(
						{ topic: "user.created", subscription: "send-welcome" },
						new RecordingHandler(),
						{
							delivery: DeliveryMode.Broadcast,
						},
					),
				).toThrow(
					anError(InvalidDeclarationError, {
						field: "on.target",
						requirement:
							'registered once per instance, and subscription "send-welcome" on topic "user.created" already is',
					}),
				);
			});
		});

		describe("when its target has a field it does not know", () => {
			it("refuses it, naming the field", () => {
				const target = {
					topic: "user.created",
					subscription: "send-welcome",
					namespace: "mail",
				};

				expect(() => flume.on(target, new RecordingHandler())).toThrow(
					anError(InvalidFlumeConfigurationError, {
						field: "on.target.namespace",
					}),
				);
			});
		});

		describe("when given a slot count below 1", () => {
			it("refuses it", () => {
				expect(() =>
					flume.on(
						{ topic: "user.created", subscription: "send-welcome" },
						new RecordingHandler(),
						{
							slots: 0,
						},
					),
				).toThrow(
					anError(InvalidDeclarationError, {
						field: "subscription.slots",
					}),
				);
			});
		});

		describe("when given a function where a handler object is required", () => {
			it("refuses it", () => {
				const callable = Object.assign(async () => {}, {
					handle: async () => {},
				});

				expect(() =>
					flume.on(
						{ topic: "user.created", subscription: "send-welcome" },
						callable,
					),
				).toThrow(
					anError(InvalidDeclarationError, {
						field: "subscription.handler",
					}),
				);
			});
		});
	});
});
