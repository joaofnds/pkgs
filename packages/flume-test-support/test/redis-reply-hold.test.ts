import { describe, expect, it } from "bun:test";
import {
	holdRedisRepliesAfter,
	holdRedisRepliesFrom,
} from "../src/redis-reply-hold";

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

const ENTRIES = Buffer.from("*1\r\n*2\r\n$4\r\nheld\r\n*0\r\n");

function repliesFrom(...chunks: Buffer[]): string {
	const filter = holdRedisRepliesFrom("held");
	return chunks.map((chunk) => filter.reply(chunk).toString()).join("");
}

describe(holdRedisRepliesFrom, () => {
	it("forwards replies that do not carry its marker", () => {
		expect(repliesFrom(REPLY, Buffer.from("$5\r\nother\r\n"))).toBe(
			"+OK\r\n$5\r\nother\r\n",
		);
	});

	it("holds the reply that carries its marker and every reply after it", () => {
		expect(repliesFrom(REPLY, ENTRIES, REPLY)).toBe("+OK\r\n");
	});

	it("finds a marker split across replies", () => {
		expect(
			repliesFrom(ENTRIES.subarray(0, 14), ENTRIES.subarray(14), REPLY),
		).toBe(ENTRIES.subarray(0, 14).toString());
	});

	it("forwards replies that carry its marker while holding answers false", () => {
		const filter = holdRedisRepliesFrom("held", () => false);

		expect(filter.reply(ENTRIES)).toEqual(ENTRIES);
	});

	it("forwards every command it is sent", () => {
		expect(holdRedisRepliesFrom("held").request(READ_HELD)).toEqual(READ_HELD);
	});
});
