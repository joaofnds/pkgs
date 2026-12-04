import { describe, expect, it } from "bun:test";
import {
	Dispatcher,
	InvalidFlumeConfigurationError,
	JsonCodec,
} from "../index";
import { anError } from "../test-support/an-error";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";

describe(Dispatcher, () => {
	describe("under a JavaScript host", () => {
		it.each([null, false, "5000"])(
			"refuses %p as its publish deadline",
			(publishDeadlineMs) => {
				const construct = () =>
					new Dispatcher(
						new FakeBroker(),
						new JsonCodec(),
						new FakeClock(),
						new FakeRandom(),
						new FakeProbe(),
						{ producer: "billing", publishDeadlineMs },
					);

				expect(construct).toThrow(
					anError(InvalidFlumeConfigurationError, {
						field: "publishDeadlineMs",
					}),
				);
			},
		);
	});
});
