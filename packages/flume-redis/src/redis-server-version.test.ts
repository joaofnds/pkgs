import { describe, expect, it } from "bun:test";

import { requireSupportedServer } from "./redis-server-version";
import { infoServer } from "./test-support/info-server";
import { UnsupportedRedisServerError } from "./unsupported-redis-server-error";

describe(requireSupportedServer, () => {
	it.each([
		["Redis 7.2.0", { redis_version: "7.2.0", redis_mode: "standalone" }],
		[
			"Valkey 7.2.5",
			{
				redis_version: "7.2.4",
				server_name: "valkey",
				valkey_version: "7.2.5",
			},
		],
		[
			"Valkey 9.2.1",
			{
				redis_version: "7.2.4",
				server_name: "valkey",
				valkey_version: "9.2.1",
			},
		],
		["Redis 7.10.0", { redis_version: "7.10.0" }],
		["Redis 8.0.0", { redis_version: "8.0.0" }],
	])("accepts %s", (_, fields) => {
		expect(() => requireSupportedServer(infoServer(fields))).not.toThrow();
	});

	describe("when the server is not a single primary", () => {
		it.each([
			["a Redis Cluster node", { redis_mode: "cluster" }, "cluster"],
			["a Valkey cluster node", { server_mode: "cluster" }, "cluster"],
			["a Sentinel", { redis_mode: "sentinel" }, "sentinel"],
		])("refuses %s", (_, mode, problem) => {
			expect(() =>
				requireSupportedServer(infoServer({ redis_version: "7.2.0", ...mode })),
			).toThrow(
				expect.objectContaining({
					constructor: UnsupportedRedisServerError,
					server: "redis",
					version: "7.2.0",
					problem,
				}),
			);
		});
	});

	describe("when the server is too old", () => {
		it("refuses Redis 7.0, naming the version", () => {
			expect(() =>
				requireSupportedServer(infoServer({ redis_version: "7.0.15" })),
			).toThrow(
				expect.objectContaining({
					constructor: UnsupportedRedisServerError,
					server: "redis",
					version: "7.0.15",
					problem: "older",
				}),
			);
		});

		it("reads the Valkey version over the Redis version a Valkey server reports", () => {
			expect(() =>
				requireSupportedServer(
					infoServer({ redis_version: "7.2.4", valkey_version: "7.0.0" }),
				),
			).toThrow(
				expect.objectContaining({
					constructor: UnsupportedRedisServerError,
					server: "valkey",
					version: "7.0.0",
					problem: "older",
				}),
			);
		});
	});

	describe("when the server's version is unreadable", () => {
		it.each([
			["no version", {}, undefined],
			[
				"a version that is not a release number",
				{ redis_version: "unstable" },
				"unstable",
			],
		])("refuses a server that reports %s", (_, fields, version) => {
			expect(() => requireSupportedServer(infoServer(fields))).toThrow(
				expect.objectContaining({
					constructor: UnsupportedRedisServerError,
					server: "redis",
					version,
					problem: "unreadable",
				}),
			);
		});
	});
});
