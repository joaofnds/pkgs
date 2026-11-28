import { describe, expect, test } from "bun:test";
import { InvalidFlumeConfigurationError } from "@joaofnds/flume";
import { SocketTimeoutError } from "redis";
import { redisReconnectOptions } from "./redis-reconnect-options";

describe("redisReconnectOptions", () => {
	test.each([{}, { socket: { reconnectStrategy: false as const } }])(
		"preserves the driver's selected default or disabled policy",
		(redis) => {
			expect(redisReconnectOptions(redis)).toBe(redis);
		},
	);

	test.each([0, 100, NaN, Infinity])(
		"refuses the constant native retry delay %s before the first dial",
		(delay) => {
			expect(() =>
				redisReconnectOptions({ socket: { reconnectStrategy: delay } }),
			).toThrow(InvalidFlumeConfigurationError);
		},
	);

	test("preserves the driver's terminal socket timeout with a custom callback", () => {
		const cause = new SocketTimeoutError(5000);
		const options = redisReconnectOptions({
			socket: { reconnectStrategy: () => 100 },
		});
		const callback = options.socket?.reconnectStrategy;
		expect(typeof callback === "function" && callback(0, cause)).toBe(false);
	});

	test.each([
		["negative", (): unknown => -1],
		["too short", (): unknown => 24],
		["too long", (): unknown => 10_001],
		["not an integer", (): unknown => 26.5],
		["no value", (): unknown => undefined],
		["async rejection", () => Promise.reject(new Error())],
		[
			"throws",
			() => {
				throw new Error();
			},
		],
	] as const)(
		"returns a terminal configuration error to the driver when a callback %s",
		async (_name, result) => {
			const options = redisReconnectOptions({
				socket: { reconnectStrategy: result as () => number },
			});
			const strategy = options.socket?.reconnectStrategy;

			expect(
				typeof strategy === "function" && strategy(0, new Error()),
			).toBeInstanceOf(InvalidFlumeConfigurationError);
			await new Promise<void>((resolve) => setImmediate(resolve));
		},
	);
});
