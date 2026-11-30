import { describe, expect, it } from "bun:test";
import { ConsumerBindingError } from "@joaofnds/flume";
import { streamId } from "./redis-registration";

describe("streamId", () => {
	it.each(["0-0", "5-1", "18446744073709551615-18446744073709551615"])(
		"accepts the native id %s",
		(id) => {
			expect(streamId(id)).toBe(id);
		},
	);

	it.each([
		"",
		"5",
		"5-",
		"-1",
		"05-1",
		"5-01",
		"5-1-1",
		"5-x",
		" 5-1",
		"18446744073709551616-0",
		"0-18446744073709551616",
	])("refuses the malformed id %p", (id) => {
		expect(() => streamId(id)).toThrow(ConsumerBindingError);
	});

	it("refuses an id that did not arrive as text", () => {
		expect(() => streamId(Buffer.from("5-1"))).toThrow(ConsumerBindingError);
	});
});
