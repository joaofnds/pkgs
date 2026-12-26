import { describe, expect, it } from "bun:test";

import { InvalidFlumeConfigurationError } from "@joaofnds/flume";
import { createFlumeInstance } from "@joaofnds/flume/adapter/testing";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";

import { redisBroker } from "./redis-broker";
import { probeWith } from "./test-support/probe-with";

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
				"a probe that leaves out an event",
				{ url, probe: probeWith({ memoryUnbounded: undefined }) },
				"probe.memoryUnbounded",
			],
			[
				"a deduplication switch that is not a boolean",
				{ url, deduplication: "yes" },
				"deduplication",
			],
			[
				"deduplication with a setting it does not read",
				{ url, deduplication: { connections: 1, windowMs: 1 } },
				"deduplication",
			],
			["a null deduplication", { url, deduplication: null }, "deduplication"],
			[
				"a confirmation of another name",
				{ url, confirm: "replicas" },
				"confirm",
			],
			[
				"confirmation by replicas with a setting it does not read",
				{ url, confirm: { replicas: 1, timeoutMs: 1 } },
				"confirm",
			],
			[
				"an option the adapter does not have",
				{ url, readCount: 10 },
				"readCount",
			],
		])("refuses %s, naming its field", (_, options, field) => {
			expect(() => redisBroker(options)(instance)).toThrow(
				expect.objectContaining({
					constructor: InvalidFlumeConfigurationError,
					field,
				}),
			);
		});
	});
});
