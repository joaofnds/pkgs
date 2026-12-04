import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Flume, InvalidFlumeConfigurationError, JsonCodec } from "../index";
import { anError } from "../test-support/an-error";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { RecordingHandler } from "../testing/recording-handler";

describe(Flume, () => {
	describe("under a JavaScript host", () => {
		let flume;

		beforeEach(() => {
			flume = new Flume({
				namespace: "billing",
				broker: new FakeBroker(),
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
	});
});
