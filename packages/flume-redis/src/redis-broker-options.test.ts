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
			"a probe",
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
		expect(() => redisBroker(options)(instance)).not.toThrow();
	});

	describe("when an option breaks its rule", () => {
		it.each([
			["an empty URL", { url: "" }, "url"],
			["a URL of another protocol", { url: "http://cache:6379" }, "url"],
			[
				"a URL whose database is not a number",
				{ url: "redis://cache/x" },
				"url",
			],
			["a host and port without a protocol", { url: "cache:6379" }, "url"],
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
				"confirmation by no replica",
				{ url: "redis://cache:6379", confirm: { replicas: 0 } },
				"confirm",
			],
			[
				"confirmation by a fractional number of replicas",
				{ url: "redis://cache:6379", confirm: { replicas: 1.5 } },
				"confirm",
			],
		])(
			"refuses %s, naming its field",
			(_, options: RedisBrokerOptions, field) => {
				expect(() => redisBroker(options)(instance)).toThrow(
					expect.objectContaining({
						constructor: InvalidFlumeConfigurationError,
						field,
					}),
				);
			},
		);
	});

	describe("when the driver cannot read the URL", () => {
		it.each([
			[
				"credentials that are not percent-encoded",
				"redis://billing:p%ss@cache",
			],
			["a database that is not a number", "redis://billing:p4ss@cache/orders"],
		])("says how to write one with %s, and repeats none of it", (_, url) => {
			expect(() => redisBroker({ url })(instance)).toThrow(
				new InvalidFlumeConfigurationError({
					field: "url",
					requirement:
						"a redis:, rediss: or unix: URL such as redis://user:password@host:6379/0, with the user and password percent-encoded and the database a number",
				}),
			);
		});
	});
});
