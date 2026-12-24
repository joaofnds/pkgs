import { describe, expect, it } from "bun:test";
import { StreamsConnectorOptions } from "../src";
import { Options } from "../src/types";
import { FakeApp } from "./fake-app";

describe(StreamsConnectorOptions, () => {
	const LONGEST_MS = 2 ** 30 - 1;
	const count = {
		setting: "reclaim.count",
		configure: (options: Options, value: number) => {
			options.reclaim.count = value;
		},
	};
	const durations = [
		{
			setting: "stream.readTimeout",
			configure: (options: Options, value: number) => {
				options.stream.readTimeout = value;
			},
		},
		{
			setting: "reclaim.interval",
			configure: (options: Options, value: number) => {
				options.reclaim.interval = value;
			},
		},
		{
			setting: "redis.commandOptions.timeout",
			configure: (options: Options, value: number) => {
				options.redis.commandOptions = { timeout: value };
			},
		},
	];

	describe.each([count, ...durations])("$setting", ({ configure }) => {
		it("accepts 1", () => {
			const options = FakeApp.withOwnStreams().options;
			configure(options, 1);

			expect(() => new StreamsConnectorOptions(options)).not.toThrow();
		});

		it.each([0, -1, 1.5, Number.NaN])("rejects %d", (value) => {
			const options = FakeApp.withOwnStreams().options;
			configure(options, value);

			expect(() => new StreamsConnectorOptions(options)).toThrow(RangeError);
		});
	});

	describe.each(durations)("$setting", ({ configure }) => {
		it("accepts the longest time that fits a timer twice", () => {
			const options = FakeApp.withOwnStreams().options;
			configure(options, LONGEST_MS);

			expect(() => new StreamsConnectorOptions(options)).not.toThrow();
		});

		it("rejects a longer time", () => {
			const options = FakeApp.withOwnStreams().options;
			configure(options, LONGEST_MS + 1);

			expect(() => new StreamsConnectorOptions(options)).toThrow(RangeError);
		});
	});
});
