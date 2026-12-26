import { describe, expect, it } from "bun:test";

import { RESP_TYPES } from "redis";

import { StreamsConnectorOptions } from "../src";
import { FakeApp } from "./fake-app";
import { FakeSettings } from "./fake-settings";

describe(StreamsConnectorOptions, () => {
	const LONGEST_MS = 2 ** 30 - 1;
	const counts = [
		{
			setting: "reclaim.count",
			configure: (options: FakeSettings, value: number) => {
				options.reclaim.count = value;
			},
		},
		{
			setting: "stream.maxLen",
			configure: (options: FakeSettings, value: number) => {
				options.stream.maxLen = value;
			},
		},
		{
			setting: "stream.deadMaxLen",
			configure: (options: FakeSettings, value: number) => {
				options.stream.deadMaxLen = value;
			},
		},
	];
	const durationsFromZero = [
		{
			setting: "redis.pingInterval",
			configure: (options: FakeSettings, value: number) => {
				options.redis.pingInterval = value;
			},
		},
		{
			setting: "reclaim.minIdleTime",
			configure: (options: FakeSettings, value: number) => {
				options.reclaim.minIdleTime = value;
			},
		},
	];
	const durations = [
		{
			setting: "stream.readTimeout",
			configure: (options: FakeSettings, value: number) => {
				options.stream.readTimeout = value;
			},
		},
		{
			setting: "reclaim.interval",
			configure: (options: FakeSettings, value: number) => {
				options.reclaim.interval = value;
			},
		},
		{
			setting: "redis.commandOptions.timeout",
			configure: (options: FakeSettings, value: number) => {
				options.redis.commandOptions = { timeout: value };
			},
		},
	];
	const limits = [
		{
			setting: "reclaim.maxDeliveries",
			configure: (options: FakeSettings, value: unknown) => {
				Object.assign(options.reclaim, { maxDeliveries: value });
			},
		},
		{
			setting: "reclaim.throughputThreshold",
			configure: (options: FakeSettings, value: unknown) => {
				Object.assign(options.reclaim, { throughputThreshold: value });
			},
		},
	];

	describe.each([...counts, ...durationsFromZero, ...durations])(
		"$setting",
		({ configure }) => {
			it("accepts 1", () => {
				const options = FakeApp.withOwnStreams().options;
				configure(options, 1);

				expect(() => new StreamsConnectorOptions(options)).not.toThrow();
			});

			it.each([-1, 1.5, Number.NaN])("rejects %d", (value) => {
				const options = FakeApp.withOwnStreams().options;
				configure(options, value);

				expect(() => new StreamsConnectorOptions(options)).toThrow(RangeError);
			});
		},
	);

	describe.each([...counts, ...durations])("$setting", ({ configure }) => {
		it("rejects 0", () => {
			const options = FakeApp.withOwnStreams().options;
			configure(options, 0);

			expect(() => new StreamsConnectorOptions(options)).toThrow(RangeError);
		});
	});

	describe.each([...durationsFromZero, ...durations])(
		"$setting",
		({ configure }) => {
			it("accepts the longest time", () => {
				const options = FakeApp.withOwnStreams().options;
				configure(options, LONGEST_MS);

				expect(() => new StreamsConnectorOptions(options)).not.toThrow();
			});

			it("rejects a longer time", () => {
				const options = FakeApp.withOwnStreams().options;
				configure(options, LONGEST_MS + 1);

				expect(() => new StreamsConnectorOptions(options)).toThrow(RangeError);
			});
		},
	);

	describe.each(limits)("$setting", ({ configure }) => {
		it("accepts Infinity", () => {
			const options = FakeApp.withOwnStreams().options;
			configure(options, Number.POSITIVE_INFINITY);

			expect(() => new StreamsConnectorOptions(options)).not.toThrow();
		});

		it.each([0, -1, Number.NaN, "5", undefined])("rejects %p", (value) => {
			const options = FakeApp.withOwnStreams().options;
			configure(options, value);

			expect(() => new StreamsConnectorOptions(options)).toThrow(RangeError);
		});
	});

	describe("when the app sends an event that it also receives", () => {
		it("rejects the options", () => {
			const app = new FakeApp({ name: "app", send: "event", receive: "event" });

			expect(() => new StreamsConnectorOptions(app.options)).toThrow(Error);
		});
	});

	describe("when it is asked for the event of a stream that the app does not receive", () => {
		it("rejects the stream", () => {
			const options = new StreamsConnectorOptions(
				FakeApp.withOwnStreams().options,
			);

			expect(() => options.eventFor("unknown")).toThrow(Error);
		});
	});

	describe.each([
		{
			setting: "redis.commandOptions.typeMapping",
			redis: {
				commandOptions: { typeMapping: { [RESP_TYPES.BLOB_STRING]: Buffer } },
			},
		},
		{ setting: "redis.keyPrefix", redis: { keyPrefix: "app:" } },
		{
			setting: "redis.commandsQueueMaxLength",
			redis: { commandsQueueMaxLength: 1000 },
		},
	])("$setting", ({ redis }) => {
		it("is rejected", () => {
			const options = FakeApp.withOwnStreams().options;
			options.redis = redis;

			expect(() => new StreamsConnectorOptions(options)).toThrow(Error);
		});
	});

	describe("when the app leaves the pingInterval undefined", () => {
		it("pings every five seconds", () => {
			const options = FakeApp.withOwnStreams().options;
			options.redis.pingInterval = undefined;

			expect(new StreamsConnectorOptions(options).pingInterval).toBe(5000);
		});
	});
});
