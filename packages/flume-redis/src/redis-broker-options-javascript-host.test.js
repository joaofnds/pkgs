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
		const url = "redis://cache:6379";

		it.each([
			["no URL", {}, "url"],
			["a URL that is not a string", { url: 6379 }, "url"],
			["a probe that is not an object", { url, probe: true }, "probe"],
			["a null probe", { url, probe: null }, "probe"],
			[
				"a probe missing a required member",
				{ url, probe: probeWith({ consumerStopped: undefined }) },
				"probe.consumerStopped",
			],
			[
				"a probe whose optional member is not a function",
				{ url, probe: probeWith({ deliveryGap: 1 }) },
				"probe.deliveryGap",
			],
			[
				"an option the adapter does not have",
				{ url, readCount: 10 },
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

function probeWith(members) {
	const ignore = () => {};
	return {
		connected: ignore,
		disconnected: ignore,
		reconnected: ignore,
		connectionAbandoned: ignore,
		reclaimed: ignore,
		reclaimFailed: ignore,
		healthCheckFailed: ignore,
		consumerStalled: ignore,
		consumerStopped: ignore,
		...members,
	};
}
