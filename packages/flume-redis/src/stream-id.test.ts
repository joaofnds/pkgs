import { describe, expect, it } from "bun:test";
import { StreamId } from "./stream-id";

describe("StreamId", () => {
	it("reads the milliseconds and the sequence of an id", () => {
		expect(StreamId.parse("1700000000000-3").toString()).toBe(
			"1700000000000-3",
		);
	});

	it("follows an id with the next sequence in the same millisecond", () => {
		expect(StreamId.parse("5-3").next().toString()).toBe("5-4");
	});

	it("follows the last sequence of a millisecond with the next millisecond", () => {
		expect(StreamId.parse("5-18446744073709551615").next().toString()).toBe(
			"6-0",
		);
	});

	it("orders ids by millisecond, then by sequence", () => {
		const ordered = ["2-0", "1-9", "1-10", "10-0"]
			.map(StreamId.parse)
			.toSorted((a, b) => (a.isBefore(b) ? -1 : b.isBefore(a) ? 1 : 0))
			.map(String);

		expect(ordered).toEqual(["1-9", "1-10", "2-0", "10-0"]);
	});

	it.each(["", "5", "5-3-1", "x-1"])("refuses %p as an id", (id) => {
		expect(() => StreamId.parse(id)).toThrow(RangeError);
	});
});
