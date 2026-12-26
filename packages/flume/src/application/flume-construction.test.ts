import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
	Flume,
	InvalidFlumeConfigurationError,
	InvalidNameError,
	JsonCodec,
	SystemClock,
} from "../index";
import { SystemRandom } from "../random/system-random";
import { anError } from "../test-support/an-error";
import { jsonBytes } from "../test-support/json-bytes";
import { publishedEnvelope } from "../test-support/published-envelope";
import { RecordingBrokerFactory } from "../test-support/recording-broker-factory";
import { ShortRandom } from "../test-support/short-random";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";

describe(Flume, () => {
	const startedAt = new Date("2026-06-18T12:00:00.000Z");
	const lowestJitter = 0;
	let server: FakeServer;

	beforeEach(() => {
		server = new FakeServer();
	});

	describe("constructor", () => {
		let factory: RecordingBrokerFactory;

		beforeEach(() => {
			factory = new RecordingBrokerFactory();
		});

		it("builds one broker for its own clock, random source and instance id", () => {
			const clock = new FakeClock(startedAt);
			const random = new FakeRandom(lowestJitter);

			const app = new Flume({
				namespace: "billing",
				broker: factory.connect,
				clock,
				random,
				probe: new FakeProbe(),
			});

			expect(factory.built).toEqual([{ id: app.instanceId, clock, random }]);
		});

		it("builds no broker for a random source that returns the wrong number of bytes", () => {
			expect(
				() =>
					new Flume({
						namespace: "billing",
						broker: factory.connect,
						random: new ShortRandom(),
					}),
			).toThrow(
				anError(InvalidFlumeConfigurationError, { field: "random.bytes" }),
			);
			expect(factory.built).toHaveLength(0);
		});

		describe("when the host passes none", () => {
			it("builds its broker for the system clock and random source", () => {
				new Flume({ namespace: "billing", broker: factory.connect });

				expect(factory.built).toEqual([
					{
						id: expect.any(String),
						clock: expect.any(SystemClock),
						random: expect.any(SystemRandom),
					},
				]);
			});
		});

		describe("when its configuration is invalid", () => {
			it("builds no broker", () => {
				expect(
					() =>
						new Flume({
							namespace: "billing",
							broker: factory.connect,
							publishDeadlineMs: 99,
						}),
				).toThrow(
					anError(InvalidFlumeConfigurationError, {
						field: "publishDeadlineMs",
					}),
				);
				expect(factory.built).toHaveLength(0);
			});
		});
	});

	describe("when the namespace is ill-formed", () => {
		it("refuses construction naming the namespace", () => {
			expect(
				() => new Flume({ namespace: "Billing", broker: server.connect }),
			).toThrow(
				anError(InvalidNameError, { kind: "namespace", value: "Billing" }),
			);
		});
	});

	it.each([1, 2 ** 31 - 1])(
		"takes a stop deadline of %p ms",
		(stopDeadlineMs) => {
			expect(
				() =>
					new Flume({
						namespace: "billing",
						broker: server.connect,
						probe: new FakeProbe(),
						stopDeadlineMs,
					}),
			).not.toThrow();
		},
	);

	describe("when the stop deadline is out of range", () => {
		it.each([0, -1, 1.5, Number.NaN, 2 ** 31])(
			"refuses a deadline of %p naming the stop deadline",
			(stopDeadlineMs) => {
				expect(
					() =>
						new Flume({
							namespace: "billing",
							broker: server.connect,
							probe: new FakeProbe(),
							stopDeadlineMs,
						}),
				).toThrow(
					anError(InvalidFlumeConfigurationError, {
						field: "stopDeadlineMs",
					}),
				);
			},
		);
	});

	describe("when the publish deadline is out of range", () => {
		it("refuses construction naming the publish deadline", () => {
			expect(
				() =>
					new Flume({
						namespace: "billing",
						broker: server.connect,
						codec: new JsonCodec(),
						probe: new FakeProbe(),
						publishDeadlineMs: 99,
					}),
			).toThrow(
				anError(InvalidFlumeConfigurationError, {
					field: "publishDeadlineMs",
				}),
			);
		});
	});

	describe("when the outage buffer's time is out of range", () => {
		it("refuses construction naming the outage buffer", () => {
			expect(
				() =>
					new Flume({
						namespace: "billing",
						broker: server.connect,
						probe: new FakeProbe(),
						outageBufferMs: -1,
					}),
			).toThrow(
				anError(InvalidFlumeConfigurationError, { field: "outageBufferMs" }),
			);
		});
	});

	describe("without a clock or random source", () => {
		let own: FakeBroker;
		let defaulted: Flume;

		beforeEach(() => {
			const ownServer = new FakeServer();

			defaulted = new Flume({
				namespace: "billing",
				broker: ownServer.connect,
				codec: new JsonCodec(),
				probe: new FakeProbe(),
			});
			own = ownServer.broker(defaulted.instanceId);
		});

		afterEach(() => defaulted.stop());

		it("stamps an event from the system clock", async () => {
			defaulted.topic("user.created");
			await defaulted.start();
			const before = new SystemClock().now();

			await defaulted.emit("user.created", "payload");

			const envelope = publishedEnvelope(own);

			expect(envelope.dispatchedAt.getTime()).toBeGreaterThanOrEqual(
				before.getTime(),
			);
			expect(envelope.dispatchedAt.getTime()).toBeLessThanOrEqual(
				new SystemClock().now().getTime(),
			);
		});

		it("names an event with a random UUID from the system random source", async () => {
			defaulted.topic("user.created");
			await defaulted.start();

			await defaulted.emit("user.created", "payload");

			expect(publishedEnvelope(own).id.value).toMatch(
				/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
			);
		});

		it("draws a 16-character hexadecimal instance id from system randomness", () => {
			const other = new Flume({
				namespace: "billing",
				broker: new FakeServer().connect,
			});

			expect(defaulted.instanceId).toMatch(/^[0-9a-f]{16}$/);
			expect(other.instanceId).toMatch(/^[0-9a-f]{16}$/);
		});

		it("draws a distinct instance id for each instance", () => {
			const other = new Flume({
				namespace: "billing",
				broker: new FakeServer().connect,
			});

			expect(other.instanceId).not.toBe(defaulted.instanceId);
		});
	});

	describe("without a codec", () => {
		const order = { orderId: "o-1", lines: [{ sku: "a", quantity: 2 }] };
		let own: FakeBroker;
		let minimal: Flume;

		beforeEach(() => {
			const ownServer = new FakeServer();

			minimal = new Flume({
				namespace: "billing",
				broker: ownServer.connect,
				probe: new FakeProbe(),
			});
			own = ownServer.broker(minimal.instanceId);
		});

		afterEach(() => minimal.stop());

		it("delivers an emitted plain object to its handler", async () => {
			const handler = new RecordingHandler();
			minimal.topic("orders");
			minimal.on({ topic: "orders", subscription: "charge" }, handler);
			await minimal.start();

			await minimal.emit("orders", order);
			await own.idle();

			expect(handler.payloads).toEqual([order]);
		});

		it("writes the payload exactly as JSON.stringify writes it", async () => {
			minimal.topic("orders");
			await minimal.start();

			await minimal.emit("orders", order);

			expect(publishedEnvelope(own).payload).toEqual(jsonBytes(order));
		});
	});
});
