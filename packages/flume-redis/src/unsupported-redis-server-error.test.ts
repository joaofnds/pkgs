import { describe, expect, it } from "bun:test";

import { UnsupportedRedisServerError } from "./unsupported-redis-server-error";

describe(UnsupportedRedisServerError, () => {
	it.each([
		[
			"an older release",
			{ server: "redis", version: "7.0.15", problem: "older" },
			"redis 7.0.15 is older than the Redis or Valkey 7.2 flume needs",
		],
		[
			"no version",
			{ server: "redis", problem: "unreadable" },
			"the redis server reports no release number, so flume cannot tell whether it is Redis or Valkey 7.2 or later",
		],
		[
			"a version that is no release number",
			{ server: "valkey", version: "unstable", problem: "unreadable" },
			'the valkey server reports release "unstable", which is not a release number, so flume cannot tell whether it is Redis or Valkey 7.2 or later',
		],
		[
			"a cluster node",
			{ server: "valkey", version: "8.1.0", problem: "cluster" },
			"the valkey server runs in cluster mode, which flume does not support: give it a server with cluster mode disabled",
		],
		[
			"a Sentinel",
			{ server: "redis", version: "7.2.0", problem: "sentinel" },
			"the redis server is a Sentinel, which holds no events: give flume an address that leads to the primary it watches",
		],
	] as const)("says what is wrong with %s", (_, unsupported, message) => {
		expect(new UnsupportedRedisServerError(unsupported).message).toBe(message);
	});
});
