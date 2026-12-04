import { describe, expect, it } from "bun:test";
import {
	createFlumeInstance,
	InvalidFlumeConfigurationError,
} from "@joaofnds/flume";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { redisBroker } from "./redis-broker";

describe(redisBroker, () => {
	describe("under a JavaScript host", () => {
		const instance = createFlumeInstance({
			clock: new FakeClock(),
			random: new FakeRandom(),
		});

		it.each([
			["no URL", {}, "url"],
			["a URL that is not a string", { url: 6379 }, "url"],
			[
				"an option the adapter does not have",
				{ url: "redis://cache:6379", readCount: 10 },
				"readCount",
			],
		])("refuses %s, naming its field", (_, options, field) => {
			const build = () => redisBroker(options)(instance);

			expect(build).toThrow(
				expect.objectContaining({
					constructor: InvalidFlumeConfigurationError,
					field,
				}),
			);
		});
	});
});
