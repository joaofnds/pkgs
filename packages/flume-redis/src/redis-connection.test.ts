import { describe, expect, it } from "bun:test";
import { FakeRandom } from "@joaofnds/flume/testing";
import { ConnectionTimeoutError, ErrorReply, SocketTimeoutError } from "redis";
import {
	createConnection,
	createReadingConnection,
	isPermanentReply,
} from "./redis-connection";

const url = "redis://127.0.0.1:6379";
const name = "flume:0123456789abcdef:control";

function reconnectStrategyOf(connection: ReturnType<typeof createConnection>) {
	const strategy = connection.options?.socket?.reconnectStrategy;
	if (typeof strategy !== "function")
		throw new Error("the connection carries no reconnect strategy");
	return strategy;
}

describe(createConnection, () => {
	it("names the connection so CLIENT LIST shows its role", () => {
		const connection = createConnection({
			url,
			name,
			random: new FakeRandom(),
		});

		expect(connection.options?.name).toBe(name);
	});

	it("fails commands at once while disconnected and pings every 3 seconds", () => {
		const connection = createConnection({
			url,
			name,
			random: new FakeRandom(),
		});

		expect(connection.options).toMatchObject({
			disableOfflineQueue: true,
			pingInterval: 3_000,
		});
	});

	it("times out a socket silent for 10 seconds", () => {
		const connection = createConnection({
			url,
			name,
			random: new FakeRandom(),
		});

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
				createConnection({ url, name, random: new FakeRandom(0.5) }),
			);

			expect(strategy(retries, cause)).toBe(delayMs);
		},
	);
});

describe(createReadingConnection, () => {
	it("times out a socket silent for the blocking read plus 10 seconds", () => {
		const connection = createReadingConnection({
			url,
			name,
			random: new FakeRandom(),
		});

		expect(connection.options?.socket?.socketTimeout).toBe(15_000);
	});

	it("names the connection so CLIENT LIST shows its subscription", () => {
		const connection = createReadingConnection({
			url,
			name,
			random: new FakeRandom(),
		});

		expect(connection.options?.name).toBe(name);
	});

	it("keeps the settings every connection dials with", () => {
		const connection = createReadingConnection({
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

describe(isPermanentReply, () => {
	it.each([
		"NOPERM this user has no permissions to access the key",
		"NOGROUP No such key or consumer group",
		"WRONGTYPE Operation against a key holding the wrong kind of value",
		"OOM command not allowed when used memory > 'maxmemory'.",
	])("reads %s as a reply reconnecting cannot fix", (message) => {
		expect(isPermanentReply(new ErrorReply(message))).toBe(true);
	});

	it.each([
		"READONLY You can't write against a read only replica.",
		"MISCONF Redis is configured to save RDB snapshots",
		"TRYAGAIN Multiple keys request during rehashing of slot",
		"CLUSTERDOWN The cluster is down",
		"LOADING Redis is loading the dataset in memory",
		"ERR an error no code names",
	])("reads %s as a reply the server may stop giving", (message) => {
		expect(isPermanentReply(new ErrorReply(message))).toBe(false);
	});

	it("reads an error that is not a server reply as one the server may stop giving", () => {
		expect(isPermanentReply(new Error("NOPERM"))).toBe(false);
	});
});
