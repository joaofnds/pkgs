import { describe, expect, it } from "bun:test";
import { InvalidFlumeConfigurationError } from "@joaofnds/flume";
import {
	createFlumeInstance,
	FakeClock,
	FakeRandom,
} from "@joaofnds/flume/testing";
import { tokenAuthenticator } from "@nats-io/transport-node";
import { natsBroker } from "./nats-broker";
import { NatsBrokerOptions } from "./nats-broker-options";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";

describe(natsBroker, () => {
	const instance = createFlumeInstance({
		clock: new FakeClock(),
		random: new FakeRandom(),
	});

	it.each([
		["one server", { servers: ["nats://127.0.0.1:4222"], replicas: 1 }],
		[
			"a cluster",
			{
				servers: ["nats://nats-1.internal:4222", "nats://nats-2.internal"],
				replicas: 3,
			},
		],
		[
			"a cluster that requires TLS",
			{
				servers: ["tls://nats-1.internal:4222", "tls://nats-2.internal"],
				replicas: 5,
			},
		],
		[
			"an authenticator",
			{
				servers: ["nats://127.0.0.1:4222"],
				replicas: 1,
				authenticator: tokenAuthenticator("secret"),
			},
		],
		[
			"a list of authenticators",
			{
				servers: ["nats://127.0.0.1:4222"],
				replicas: 1,
				authenticator: [tokenAuthenticator("a"), tokenAuthenticator("b")],
			},
		],
		[
			"a probe that implements only the required members",
			{
				servers: ["nats://127.0.0.1:4222"],
				replicas: 1,
				probe: new RecordingBrokerProbe(),
			},
		],
		[
			"publish deduplication",
			{
				servers: ["nats://127.0.0.1:4222"],
				replicas: 1,
				deduplication: true,
			},
		],
		[
			"a probe that implements every member",
			{
				servers: ["nats://127.0.0.1:4222"],
				replicas: 1,
				probe: new RecordingBrokerProbe(),
			},
		],
	])("builds a broker for %s", (_, options: NatsBrokerOptions) => {
		const build = () => natsBroker(options)(instance);

		expect(build).not.toThrow();
	});

	it.each([
		["no servers", { servers: [], replicas: 1 }, "servers"],
		[
			"a server without a protocol",
			{ servers: ["nats:4222"], replicas: 1 },
			"servers",
		],
		[
			"a server of another protocol",
			{ servers: ["ws://a:4222"], replicas: 1 },
			"servers",
		],
		[
			"servers that disagree on TLS",
			{ servers: ["nats://a:4222", "tls://b:4222"], replicas: 1 },
			"servers",
		],
		[
			"a server without a host",
			{ servers: ["nats://"], replicas: 1 },
			"servers",
		],
		["an empty server", { servers: [""], replicas: 1 }, "servers"],
		[
			"a server that names a user",
			{ servers: ["nats://billing@a:4222"], replicas: 1 },
			"servers",
		],
		[
			"a server that holds a password",
			{ servers: ["nats://:secret@a:4222"], replicas: 1 },
			"servers",
		],
		["no replica", { servers: ["nats://a:4222"], replicas: 0 }, "replicas"],
		[
			"more replicas than JetStream keeps",
			{ servers: ["nats://a:4222"], replicas: 6 },
			"replicas",
		],
		[
			"a fractional replica count",
			{ servers: ["nats://a:4222"], replicas: 1.5 },
			"replicas",
		],
		[
			"a deduplication switch that is not a boolean",
			{
				servers: ["nats://a:4222"],
				replicas: 1,
				deduplication: "yes" as never,
			},
			"deduplication",
		],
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
