import { describe, expect, it } from "bun:test";
import {
	createFlumeInstance,
	InvalidFlumeConfigurationError,
} from "@joaofnds/flume";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { redisBroker } from "./redis-broker";
import { RedisBrokerOptions } from "./redis-broker-options";

describe(redisBroker, () => {
	const instance = createFlumeInstance({
		clock: new FakeClock(),
		random: new FakeRandom(),
	});

	it.each([
		["a redis URL", "redis://127.0.0.1:6379"],
		["a TLS URL", "rediss://cache.internal:6380/2"],
		["a unix socket URL", "unix:///var/run/redis.sock"],
	])("builds a broker for %s", (_, url) => {
		const broker = redisBroker({ url })(instance);

		expect(broker.connected).toBe(false);
	});

	it.each([
		["an empty URL", { url: "" }, "url"],
		["a URL of another protocol", { url: "http://cache:6379" }, "url"],
		["a URL whose database is not a number", { url: "redis://cache/x" }, "url"],
		["a host and port without a protocol", { url: "cache:6379" }, "url"],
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
