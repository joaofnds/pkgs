import { describe, expect, it } from "bun:test";
import {
	createFlumeInstance,
	InvalidFlumeConfigurationError,
} from "@joaofnds/flume";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { natsBroker } from "./nats-broker";

describe(natsBroker, () => {
	describe("under a JavaScript host", () => {
		const instance = createFlumeInstance({
			clock: new FakeClock(),
			random: new FakeRandom(),
		});
		const servers = ["nats://127.0.0.1:4222"];

		it.each([
			["no servers", {}, "servers"],
			["a server list that is one string", { servers: servers[0] }, "servers"],
			["a server that is not a string", { servers: [4222] }, "servers"],
			[
				"an authenticator that is not a function",
				{ servers, authenticator: "secret" },
				"authenticator",
			],
			[
				"an authenticator list holding something else",
				{ servers, authenticator: [() => ({}), "secret"] },
				"authenticator",
			],
			["a probe that is not an object", { servers, probe: true }, "probe"],
			["a null probe", { servers, probe: null }, "probe"],
			[
				"a probe missing a required member",
				{
					servers,
					probe: probeWith({ consumerStopped: undefined }),
				},
				"probe.consumerStopped",
			],
			[
				"a probe whose optional member is not a function",
				{ servers, probe: probeWith({ deliveryGap: 1 }) },
				"probe.deliveryGap",
			],
			[
				"an option the adapter does not have",
				{ servers, concurrency: 10 },
				"concurrency",
			],
		])("refuses %s, naming its field", (_, options, field) => {
			const build = () => natsBroker(options)(instance);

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
		statusWatchFailed: ignore,
		abandonedConnectionFailed: ignore,
		deliveryFailed: ignore,
		consumerStopped: ignore,
		consumerStalled: ignore,
		consumerDegraded: ignore,
		...members,
	};
}
