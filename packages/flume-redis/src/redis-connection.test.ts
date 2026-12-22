import { describe, expect, it } from "bun:test";
import { ErrorReply } from "redis";
import { isPermanentReply } from "./redis-connection";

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
