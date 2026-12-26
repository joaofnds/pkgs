import { describe, expect, it } from "bun:test";

import { StreamId } from "./stream-id";

describe(StreamId, () => {
	it("reads the milliseconds and the sequence of an id", () => {
		expect(StreamId.parse("1700000000000-3").toString()).toBe(
			"1700000000000-3",
		);
	});

	it("reads the milliseconds of an id as its time", () => {
		expect(StreamId.timeOf("1700000000000-3")).toBe(1_700_000_000_000);
	});

	it("follows an id with the next sequence in the same millisecond", () => {
		expect(StreamId.parse("5-3").next().toString()).toBe("5-4");
	});

	it("follows the last sequence of a millisecond with the next millisecond", () => {
		expect(StreamId.parse("5-18446744073709551615").next().toString()).toBe(
			"6-0",
		);
	});

	it.each([
		["the same millisecond and an earlier sequence", "1-9", "1-10"],
		["an earlier millisecond and a later sequence", "1-10", "2-0"],
		["an earlier millisecond of fewer digits", "2-0", "10-0"],
	])("puts an id of %s first", (_, earlier, later) => {
		const [first, second] = [earlier, later].map(StreamId.parse);

		expect([first.isBefore(second), second.isBefore(first)]).toEqual([
			true,
			false,
		]);
	});

	it("puts an id nowhere before itself", () => {
		const id = StreamId.parse("5-3");

		expect(id.isBefore(id)).toBe(false);
	});

	it.each([
		["5-3", true],
		["18446744073709551615-18446744073709551615", true],
		["18446744073709551616-0", false],
		["0-18446744073709551616", false],
		["next", false],
		["1", false],
		["01-0", false],
	])("tells whether %p can be parsed", (id, parses) => {
		expect(StreamId.canParse(id)).toBe(parses);
	});

	it("starts a time between two milliseconds at the later one", () => {
		expect(StreamId.firstAt(1700000000000.4).toString()).toBe(
			"1700000000001-0",
		);
	});

	it("knows the last id a stream can hold", () => {
		const ids = [
			"18446744073709551615-18446744073709551615",
			"18446744073709551615-18446744073709551614",
		].map(StreamId.parse);

		expect(ids.map((id) => id.isLast)).toEqual([true, false]);
	});

	describe("when the text is no stream id", () => {
		it.each([
			"",
			"5",
			"5-3-1",
			"x-1",
			"05-3",
			"18446744073709551616-0",
			"0-18446744073709551616",
		])("refuses %p", (id) => {
			expect(() => StreamId.parse(id)).toThrow(RangeError);
		});
	});
});
