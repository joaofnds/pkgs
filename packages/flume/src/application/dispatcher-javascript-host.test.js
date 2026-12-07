import { describe, expect, it } from "bun:test";
import {
	DeclaredTopics,
	Dispatcher,
	InvalidFlumeConfigurationError,
	JsonCodec,
} from "../index";
import { anError } from "../test-support/an-error";
import { UNSWEPT_TOPICS } from "../test-support/unswept-topics";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";

describe(Dispatcher, () => {
	describe("under a JavaScript host", () => {
		it.each([null, false, "5000"])(
			"refuses %p as its publish deadline",
			(publishDeadlineMs) => {
				const clock = new FakeClock();
				const random = new FakeRandom();
				const publisher = new FakeServer().connect({
					id: "0000000000000001",
					clock,
					random,
				});
				const construct = () =>
					new Dispatcher({
						publisher,
						topics: new DeclaredTopics(
							publisher.topology,
							clock,
							UNSWEPT_TOPICS,
						),
						codec: new JsonCodec(),
						clock,
						random,
						probe: new FakeProbe(),
						producer: "billing",
						publishDeadlineMs,
					});

				expect(construct).toThrow(
					anError(InvalidFlumeConfigurationError, {
						field: "publishDeadlineMs",
					}),
				);
			},
		);
	});
});
