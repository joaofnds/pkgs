import { describe, expect, it } from "bun:test";
import {
	createFlumeInstance,
	InvalidFlumeConfigurationError,
} from "@joaofnds/flume";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { tokenAuthenticator } from "@nats-io/transport-node";
import { natsBroker } from "./nats-broker";
import { NatsBrokerOptions } from "./nats-broker-options";
import { NoopBrokerProbe } from "./noop-broker-probe";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";

describe(natsBroker, () => {
	const instance = createFlumeInstance({
		clock: new FakeClock(),
		random: new FakeRandom(),
	});

	it.each([
		["one server", { servers: ["nats://127.0.0.1:4222"] }],
		[
			"a cluster",
			{ servers: ["nats://nats-1.internal:4222", "nats://nats-2.internal"] },
		],
		[
			"a cluster that requires TLS",
			{ servers: ["tls://nats-1.internal:4222", "tls://nats-2.internal"] },
		],
		[
			"an authenticator",
			{
				servers: ["nats://127.0.0.1:4222"],
				authenticator: tokenAuthenticator("secret"),
			},
		],
		[
			"a list of authenticators",
			{
				servers: ["nats://127.0.0.1:4222"],
				authenticator: [tokenAuthenticator("a"), tokenAuthenticator("b")],
			},
		],
		[
			"a probe that implements only the required members",
			{ servers: ["nats://127.0.0.1:4222"], probe: new NoopBrokerProbe() },
		],
		[
			"a probe that implements every member",
			{ servers: ["nats://127.0.0.1:4222"], probe: new RecordingBrokerProbe() },
		],
	])("builds a broker for %s", (_, options: NatsBrokerOptions) => {
		const broker = natsBroker(options)(instance);

		expect(broker.connected).toBe(false);
	});

	it.each([
		["no servers", { servers: [] }, "servers"],
		["a server without a protocol", { servers: ["nats:4222"] }, "servers"],
		["a server of another protocol", { servers: ["ws://a:4222"] }, "servers"],
		[
			"servers that disagree on TLS",
			{ servers: ["nats://a:4222", "tls://b:4222"] },
			"servers",
		],
		["a server without a host", { servers: ["nats://"] }, "servers"],
		["an empty server", { servers: [""] }, "servers"],
	])("refuses %s, naming its field", (_, options: NatsBrokerOptions, field) => {
		const build = () => natsBroker(options)(instance);

		expect(build).toThrow(
			expect.objectContaining({
				constructor: InvalidFlumeConfigurationError,
				field,
			}),
		);
	});
});
