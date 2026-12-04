import { describe, expect, it } from "bun:test";
import { requireSupportedServer } from "./redis-server-version";
import { UnsupportedRedisServerError } from "./unsupported-redis-server-error";

function infoServer(fields: Record<string, string>): string {
	const lines = Object.entries(fields).map(([key, value]) => `${key}:${value}`);
	return ["# Server", ...lines, ""].join("\r\n");
}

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
		["Redis 8.12.0", { redis_version: "8.12.0" }],
	])("accepts %s", (_, fields) => {
		const check = () => requireSupportedServer(infoServer(fields));

		expect(check).not.toThrow();
	});

	it("refuses Redis 7.0, naming the version", () => {
		const check = () =>
			requireSupportedServer(infoServer({ redis_version: "7.0.15" }));

		expect(check).toThrow(
			expect.objectContaining({
				constructor: UnsupportedRedisServerError,
				server: "redis",
				version: "7.0.15",
				problem: "older",
			}),
		);
	});

	it("reads the Valkey version over the Redis version a Valkey server reports", () => {
		const check = () =>
			requireSupportedServer(
				infoServer({ redis_version: "7.2.4", valkey_version: "7.0.0" }),
			);

		expect(check).toThrow(
			expect.objectContaining({
				constructor: UnsupportedRedisServerError,
				server: "valkey",
				version: "7.0.0",
				problem: "older",
			}),
		);
	});

	it.each([
		["no version", {}, undefined],
		[
			"a version that is not a release number",
			{ redis_version: "unstable" },
			"unstable",
		],
	])("refuses a server that reports %s as unreadable", (_, fields, version) => {
		const check = () => requireSupportedServer(infoServer(fields));

		expect(check).toThrow(
			expect.objectContaining({
				constructor: UnsupportedRedisServerError,
				server: "redis",
				version,
				problem: "unreadable",
			}),
		);
	});
});
