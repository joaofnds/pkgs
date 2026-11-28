import { describe, expect, it, spyOn } from "bun:test";
import { InvalidFlumeConfigurationError } from "@joaofnds/flume";
import { NodeConnectionOptions } from "@nats-io/transport-node";
import { nativeReconnect } from "./native-reconnect";

describe(nativeReconnect, () => {
	it("uses the TCP and TLS jitter ranges with an unlimited server budget", () => {
		expect(nativeReconnect({})).toMatchObject({
			maxReconnectAttempts: -1,
			reconnectTimeWait: 2000,
			reconnectJitter: 1000,
			reconnectJitterTLS: 2000,
		});
	});
	it.each([
		{ maxReconnectAttempts: 0 },
		{ maxReconnectAttempts: 21 },
		{ reconnectTimeWait: 249 },
		{ reconnectTimeWait: 30001 },
		{ reconnectJitter: 0 },
		{ reconnectJitterTLS: 5001 },
		{ reconnectDelayHandler: () => 500, reconnectTimeWait: 1000 },
		{ reconnectToServer: () => null },
		{ reconnect: false, maxReconnectAttempts: 2 },
	] satisfies NodeConnectionOptions[])(
		"rejects an unsupported or overlapping native option %j",
		(options) => {
			expect(() => nativeReconnect(options)).toThrow(
				InvalidFlumeConfigurationError,
			);
		},
	);
	it.each([0, 249, 35001, Infinity, 0.5])(
		"rejects a native callback returning %j",
		(value) => {
			const delay = nativeReconnect({
				reconnectDelayHandler: () => value,
			}).reconnectDelayHandler;
			expect(() => delay?.()).toThrow(InvalidFlumeConfigurationError);
		},
	);
});

it.each([
	[250, 250, 300],
	[1000, 800, 1200],
	[35000, 28000, 35000],
])(
	"spreads a constant native nominal delay %d within its validated interval",
	(nominal, lower, upper) => {
		const sample = spyOn(Math, "random");
		try {
			const delay = nativeReconnect({
				reconnectDelayHandler: () => nominal,
			}).reconnectDelayHandler;
			sample.mockReturnValue(0);
			expect(delay?.()).toBe(lower);
			sample.mockReturnValue(0.9999999);
			expect(delay?.()).toBe(upper);
		} finally {
			sample.mockRestore();
		}
	},
);
