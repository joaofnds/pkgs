import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	Flume,
	InvalidDeclarationError,
	InvalidFlumeConfigurationError,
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
			["a null retry policy", { retry: null }, "subscription.retry"],
			[
				"a retry policy that is plain data",
				{ retry: { maxAttempts: 3 } },
				"subscription.retry",
			],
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
			const register = () =>
				flume.on("jobs", "work", new RecordingHandler(), options);

			expect(register).toThrow(
				anError(InvalidFlumeConfigurationError, { field }),
			);
		});

		it.each([null, false, "5000"])(
			"refuses %p as its publish deadline",
			(publishDeadlineMs) => {
				const construct = () =>
					new Flume({
						namespace: "billing",
						broker: new FakeServer().connect,
						codec: new JsonCodec(),
						clock: new FakeClock(),
						random: new FakeRandom(),
						probe: new FakeProbe(),
						publishDeadlineMs,
					});

				expect(construct).toThrow(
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
			["an option it does not support", { partitions: 3 }, "topic.partitions"],
			[
				"a retention not built by Retention",
				{ retention: { strategy: "untilAcknowledged", maxAgeMs: 1 } },
				"retention",
			],
		])("refuses a topic with %s, naming it", (_, options, field) => {
			const declare = () => flume.topic("orders", options);

			expect(declare).toThrow(anError(InvalidDeclarationError, { field }));
		});

		it.each([
			["a broker in place of a broker factory", new FakeServer()],
			["no broker factory", undefined],
		])("refuses %s, naming it", (_, broker) => {
			const construct = () => new Flume({ namespace: "billing", broker });

			expect(construct).toThrow(
				anError(InvalidFlumeConfigurationError, { field: "broker" }),
			);
		});

		it.each([
			["a misspelled option", { stopDeadline: 5_000 }, "stopDeadline"],
			["a codec without decode", { codec: {} }, "codec.decode"],
			[
				"a codec whose encodeInto is not a function",
				{ codec: { decode: () => null, encodeInto: true } },
				"codec.encodeInto",
			],
			["a clock without now", { clock: {} }, "clock.now"],
			["a random source without fraction", { random: {} }, "random.fraction"],
			["a null probe", { probe: null }, "probe"],
			["a probe without published", { probe: {} }, "probe.published"],
			[
				"a probe whose optional member is not a function",
				{ probe: Object.assign(new FakeProbe(), { subscriptionEnded: "log" }) },
				"probe.subscriptionEnded",
			],
			[
				"a consumer end policy, which it no longer takes",
				{ onConsumerEnded: () => "stop" },
				"onConsumerEnded",
			],
		])("refuses %s, naming it", (_, options, field) => {
			const construct = () =>
				new Flume({
					namespace: "billing",
					broker: new FakeServer().connect,
					...options,
				});

			expect(construct).toThrow(
				anError(InvalidFlumeConfigurationError, { field }),
			);
		});
	});
});
