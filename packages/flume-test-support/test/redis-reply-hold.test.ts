import { describe, expect, it } from "bun:test";
import { holdRedisRepliesAfter } from "../src/redis-reply-hold";

function command(...args: string[]): Buffer {
	const bulks = args.map((arg) => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`);
	return Buffer.from(`*${args.length}\r\n${bulks.join("")}`);
}

const READ_HELD = command("XREADGROUP", "GROUP", "g", "c", "STREAMS", "held");
const REPLY = Buffer.from("+OK\r\n");

function heldReads() {
	return holdRedisRepliesAfter(
		(args) => args[0] === "XREADGROUP" && args.includes("held"),
	);
}

function repliesAfter(...requests: Buffer[]): string {
	const filter = heldReads();
	for (const request of requests) filter.request(request);
	return filter.reply(REPLY).toString();
}

describe(holdRedisRepliesAfter, () => {
	it("forwards every command it is sent", () => {
		const requests = Buffer.concat([command("PING"), READ_HELD]);

		expect(heldReads().request(requests)).toEqual(requests);
	});

	it("forwards replies until a matching command", () => {
		const other = command("XREADGROUP", "GROUP", "g", "c", "STREAMS", "other");

		expect(repliesAfter(command("PING"), other)).toBe("+OK\r\n");
	});

	it("holds every reply after a matching command", () => {
		expect(repliesAfter(command("PING"), READ_HELD, command("PING"))).toBe("");
	});

	it("finds a matching command split across chunks", () => {
		expect(repliesAfter(READ_HELD.subarray(0, 7), READ_HELD.subarray(7))).toBe(
			"",
		);
	});

	it("reads an argument by its size, line breaks included", () => {
		const set = command("SET", "k", READ_HELD.toString());

		expect(repliesAfter(set)).toBe("+OK\r\n");
	});
});
