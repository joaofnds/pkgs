import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
	Flume,
	InvalidDeclarationError,
	InvalidFlumeConfigurationError,
	InvalidNameError,
	JsonCodec,
} from "../index";
import { anError } from "../test-support/an-error";
import { rejectionOf } from "../test-support/rejection-of";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";

describe(Flume, () => {
	describe("under a JavaScript host", () => {
		let flume;

		beforeEach(() => {
			flume = new Flume({
				namespace: "billing",
				broker: new FakeServer().connect,
				codec: new JsonCodec(),
				clock: new FakeClock(),
				random: new FakeRandom(),
				probe: new FakeProbe(),
			});
		});

		afterEach(() => flume.stop());

		it.each([
			["null retry options", { retry: null }, "subscription.retry"],
			["retry options that are a number", { retry: 3 }, "subscription.retry"],
			["a null delivery mode", { delivery: null }, "subscription.delivery"],
			[
				"a start that is neither new nor retained",
				{ from: "oldest" },
				"subscription.from",
			],
			[
				"a misspelled option",
				{ execuiton: { slots: 1 } },
				"subscription.execuiton",
			],
		])("refuses %s, naming it", (_, options, field) => {
			expect(() =>
				flume.on(
					{ topic: "jobs", subscription: "work" },
					new RecordingHandler(),
					options,
				),
			).toThrow(anError(InvalidDeclarationError, { field }));
		});

		it.each([null, false, "5000"])(
			"refuses %p as its publish deadline",
			(publishDeadlineMs) => {
				expect(
					() =>
						new Flume({
							namespace: "billing",
							broker: new FakeServer().connect,
							codec: new JsonCodec(),
							clock: new FakeClock(),
							random: new FakeRandom(),
							probe: new FakeProbe(),
							publishDeadlineMs,
						}),
				).toThrow(
					anError(InvalidFlumeConfigurationError, {
						field: "publishDeadlineMs",
					}),
				);
			},
		);

		it("refuses a start option it does not support, naming it", async () => {
			const started = flume.start({ retries: 3 });

			expect(await rejectionOf(started)).toEqual(
				anError(InvalidFlumeConfigurationError, { field: "start.retries" }),
			);
		});

		it("refuses a declaration mode other than create or verify", async () => {
			const started = flume.start({ declare: "skip" });

			expect(await rejectionOf(started)).toEqual(
				anError(InvalidFlumeConfigurationError, { field: "start.declare" }),
			);
		});

		it.each([
			["start", () => flume.start({ signal: "soon" })],
			["declare", () => flume.declare({ signal: "soon" })],
			["retire", () => flume.retire([], { signal: "soon" })],
		])(
			"refuses a %s signal that is no AbortSignal",
			async (operation, call) => {
				expect(await rejectionOf(call())).toEqual(
					anError(InvalidFlumeConfigurationError, {
						field: `${operation}.signal`,
					}),
				);
			},
		);

		it.each(["parked", "redrive"])(
			"refuses a %s signal that is no AbortSignal",
			async (operation) => {
				await flume.start();

				const listing = flume[operation](
					{ topic: "orders", subscription: "charge" },
					{ limit: 1, signal: "soon" },
				);

				expect(await rejectionOf(listing)).toEqual(
					anError(InvalidFlumeConfigurationError, {
						field: `${operation}.signal`,
					}),
				);
			},
		);

		it.each([
			[
				"an option it does not support",
				{ eventId: "order-42" },
				"emit.eventId",
			],
			["an id it holds no value for", { id: undefined }, "emit.id"],
		])("refuses an emit with %s, naming it", async (_, options, field) => {
			flume.topic("orders");
			await flume.start();

			const emitted = flume.emit("orders", "one", options);

			expect(await rejectionOf(emitted)).toEqual(
				anError(InvalidFlumeConfigurationError, { field }),
			);
		});

		it.each(["parked", "redrive"])(
			"refuses a %s call without options, naming the limit",
			async (operation) => {
				await flume.start();

				const listing = flume[operation]({
					topic: "orders",
					subscription: "charge",
				});

				expect(await rejectionOf(listing)).toEqual(
					anError(InvalidFlumeConfigurationError, {
						field: `${operation}.limit`,
					}),
				);
			},
		);

		it("refuses a registration on a topic's bare name, showing what a target is", () => {
			expect(() => flume.on("orders", new RecordingHandler())).toThrow(
				anError(InvalidFlumeConfigurationError, {
					message:
						'on.target must be an object such as { topic: "orders", subscription: "charge" }',
				}),
			);
		});

		it("refuses a typed topic without a parse, naming it", () => {
			const target = { topic: { name: "orders" }, subscription: "charge" };

			expect(() => flume.on(target, new RecordingHandler())).toThrow(
				anError(InvalidDeclarationError, { field: "subscription.topic.parse" }),
			);
		});

		it("refuses a handler without a handle method on a typed topic", () => {
			const target = {
				topic: { name: "orders", parse: (payload) => payload },
				subscription: "charge",
			};

			expect(() => flume.on(target, {})).toThrow(
				anError(InvalidDeclarationError, { field: "subscription.handler" }),
			);
		});

		it.each([null, undefined, 1, {}])(
			"refuses %p as an emit's topic",
			async (topic) => {
				await flume.start();

				const emitted = flume.emit(topic, "one");

				expect(await rejectionOf(emitted)).toEqual(
					anError(InvalidNameError, { kind: "topic" }),
				);
			},
		);

		it("refuses to retire a topic's bare name, showing what a target is", async () => {
			expect(await rejectionOf(flume.retire(["orders"]))).toEqual(
				anError(InvalidFlumeConfigurationError, {
					message:
						'retire.targets must be an object such as { topic: "orders", subscription: "charge" }',
				}),
			);
		});

		it("starts after a start refused for its signal", async () => {
			await rejectionOf(flume.start({ signal: "soon" }));

			await flume.start();

			expect(flume.status().connected).toBe(true);
		});

		it.each([
			["an option it does not support", { partitions: 3 }, "topic.partitions"],
			[
				"a retention not built by Retention",
				{ retention: { strategy: "untilAcknowledged", maxAgeMs: 1 } },
				"topic.retention",
			],
			["a null retention", { retention: null }, "topic.retention"],
			[
				"a null deduplication window",
				{ deduplicationWindowMs: null },
				"topic.deduplicationWindowMs",
			],
		])("refuses a topic with %s, naming it", (_, options, field) => {
			expect(() => flume.topic("orders", options)).toThrow(
				anError(InvalidDeclarationError, { field }),
			);
		});

		it.each([
			["a broker in place of a broker factory", new FakeServer()],
			["no broker factory", undefined],
		])("refuses %s, naming it", (_, broker) => {
			expect(() => new Flume({ namespace: "billing", broker })).toThrow(
				anError(InvalidFlumeConfigurationError, { field: "broker" }),
			);
		});

		it.each([
			["a misspelled option", { stopDeadline: 5_000 }, "stopDeadline"],
			["a codec without decode", { codec: {} }, "codec.decode"],
			[
				"a codec without encodeInto",
				{ codec: { decode: () => null } },
				"codec.encodeInto",
			],
			["a clock without now", { clock: {} }, "clock.now"],
			["a random source without fraction", { random: {} }, "random.fraction"],
			["a null probe", { probe: null }, "probe"],
			["a probe without published", { probe: {} }, "probe.published"],
			[
				"a probe that leaves out an event",
				{ probe: Object.assign(new FakeProbe(), { gap: undefined }) },
				"probe.gap",
			],
		])("refuses %s, naming it", (_, options, field) => {
			expect(
				() =>
					new Flume({
						namespace: "billing",
						broker: new FakeServer().connect,
						...options,
					}),
			).toThrow(anError(InvalidFlumeConfigurationError, { field }));
		});
	});
});
