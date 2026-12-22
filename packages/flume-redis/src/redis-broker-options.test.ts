import { describe, expect, it } from "bun:test";
import { InvalidFlumeConfigurationError } from "@joaofnds/flume";
import {
	createFlumeInstance,
	FakeClock,
	FakeRandom,
} from "@joaofnds/flume/testing";
import { redisBroker } from "./redis-broker";
import { RedisBrokerOptions } from "./redis-broker-options";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";

describe(redisBroker, () => {
	const instance = createFlumeInstance({
		clock: new FakeClock(),
		random: new FakeRandom(),
	});

	it.each([
		["a redis URL", { url: "redis://127.0.0.1:6379" }],
		["a TLS URL", { url: "rediss://cache.internal:6380/2" }],
		["a unix socket URL", { url: "unix:///var/run/redis.sock" }],
		[
			"a probe that implements only the required members",
			{
				url: "redis://127.0.0.1:6379",
				probe: {
					connected() {},
					disconnected() {},
					reconnected() {},
					dialFailed() {},
				},
			},
		],
		[
			"a probe that implements every member",
			{ url: "redis://127.0.0.1:6379", probe: new RecordingBrokerProbe() },
		],
		[
			"publish deduplication",
			{ url: "redis://127.0.0.1:6379", deduplication: true },
		],
		[
			"publish deduplication over its own number of connections",
			{
				url: "redis://127.0.0.1:6379",
				deduplication: true,
				deduplicationConnections: 1,
			},
		],
		[
			"confirmation by the primary",
			{ url: "redis://127.0.0.1:6379", confirm: "primary" as const },
		],
		[
			"confirmation by the disk",
			{ url: "redis://127.0.0.1:6379", confirm: "disk" as const },
		],
		[
			"confirmation by replicas",
			{ url: "redis://127.0.0.1:6379", confirm: { replicas: 2 } },
		],
	])("builds a broker for %s", (_, options: RedisBrokerOptions) => {
		const build = () => redisBroker(options)(instance);

		expect(build).not.toThrow();
	});

	it.each([
		["an empty URL", { url: "" }, "url"],
		["a URL of another protocol", { url: "http://cache:6379" }, "url"],
		["a URL whose database is not a number", { url: "redis://cache/x" }, "url"],
		["a host and port without a protocol", { url: "cache:6379" }, "url"],
		[
			"a deduplication switch that is not a boolean",
			{ url: "redis://cache:6379", deduplication: "yes" as never },
			"deduplication",
		],
		[
			"no deduplication connection",
			{
				url: "redis://cache:6379",
				deduplication: true,
				deduplicationConnections: 0,
			},
			"deduplicationConnections",
		],
		[
			"a fractional number of deduplication connections",
			{
				url: "redis://cache:6379",
				deduplication: true,
				deduplicationConnections: 1.5,
			},
			"deduplicationConnections",
		],
		[
			"deduplication connections without deduplication",
			{ url: "redis://cache:6379", deduplicationConnections: 4 },
			"deduplicationConnections",
		],
		[
			"a confirmation of another name",
			{ url: "redis://cache:6379", confirm: "replicas" as never },
			"confirm",
		],
		[
			"confirmation by no replica",
			{ url: "redis://cache:6379", confirm: { replicas: 0 } },
			"confirm",
		],
		[
			"confirmation by a fractional number of replicas",
			{ url: "redis://cache:6379", confirm: { replicas: 1.5 } },
			"confirm",
		],
		[
			"confirmation by replicas with a setting it does not read",
			{
				url: "redis://cache:6379",
				confirm: { replicas: 1, timeoutMs: 1 } as never,
			},
			"confirm",
		],
	])(
		"refuses %s, naming its field",
		(_, options: RedisBrokerOptions, field) => {
			const build = () => redisBroker(options)(instance);

			expect(build).toThrow(
				expect.objectContaining({
					constructor: InvalidFlumeConfigurationError,
					field,
				}),
			);
		},
	);
});
