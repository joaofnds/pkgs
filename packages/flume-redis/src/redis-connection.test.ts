import { describe, expect, it } from "bun:test";
import { FakeRandom } from "@joaofnds/flume/testing";
import { ConnectionTimeoutError, SocketTimeoutError } from "redis";
import { openConnection, openReadingConnection } from "./redis-connection";

const url = "redis://127.0.0.1:6379";
const name = "flume:0123456789abcdef:control";

function reconnectStrategyOf(connection: ReturnType<typeof openConnection>) {
	const strategy = connection.options?.socket?.reconnectStrategy;
	if (typeof strategy !== "function")
		throw new Error("the connection carries no reconnect strategy");
	return strategy;
}

describe(openConnection, () => {
	it("names the connection so CLIENT LIST shows its role", () => {
		const connection = openConnection({ url, name, random: new FakeRandom() });

		expect(connection.options?.name).toBe(name);
	});

	it("fails commands at once while disconnected and pings every 3 seconds", () => {
		const connection = openConnection({ url, name, random: new FakeRandom() });

		expect(connection.options).toMatchObject({
			disableOfflineQueue: true,
			pingInterval: 3_000,
		});
	});

	it("times out a socket silent for 10 seconds", () => {
		const connection = openConnection({ url, name, random: new FakeRandom() });

		expect(connection.options?.socket?.socketTimeout).toBe(10_000);
	});

	it.each([
		{
			failure: "a socket timeout",
			cause: new SocketTimeoutError(10_000),
			retries: 0,
			delayMs: 125,
		},
		{
			failure: "a connect timeout",
			cause: new ConnectionTimeoutError(),
			retries: 3,
			delayMs: 1_000,
		},
		{
			failure: "a refused connection",
			cause: new Error("connect ECONNREFUSED"),
			retries: 20,
			delayMs: 5_000,
		},
	])(
		"redials $delayMs ms after retry $retries failed with $failure",
		({ cause, retries, delayMs }) => {
			const strategy = reconnectStrategyOf(
				openConnection({ url, name, random: new FakeRandom(0.5) }),
			);

			expect(strategy(retries, cause)).toBe(delayMs);
		},
	);
});

describe(openReadingConnection, () => {
	it("times out a socket silent for the blocking read plus 10 seconds", () => {
		const connection = openReadingConnection({
			url,
			name,
			random: new FakeRandom(),
		});

		expect(connection.options?.socket?.socketTimeout).toBe(15_000);
	});

	it("names the connection so CLIENT LIST shows its subscription", () => {
		const connection = openReadingConnection({
			url,
			name,
			random: new FakeRandom(),
		});

		expect(connection.options?.name).toBe(name);
	});

	it("keeps the settings every connection dials with", () => {
		const connection = openReadingConnection({
			url,
			name,
			random: new FakeRandom(),
		});

		expect(connection.options).toMatchObject({
			disableOfflineQueue: true,
			pingInterval: 3_000,
		});
	});
});
