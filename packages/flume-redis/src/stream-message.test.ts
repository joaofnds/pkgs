import { describe, expect, it } from "bun:test";
import { BrokerError } from "./broker-error";
import { idOf } from "./stream-message";

describe("idOf", () => {
	it.each(["0-0", "5-1", "1700000000000-12"])(
		"accepts the delivered id %s",
		(id) => {
			expect(idOf(id)).toBe(id);
		},
	);

	it("accepts a delivered id that arrives as bytes", () => {
		expect(idOf(Buffer.from("5-1"))).toBe("5-1");
	});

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
		"100000000000000000000-0",
	])("refuses the malformed delivered id %p", (id) => {
		expect(() => idOf(id)).toThrow(BrokerError);
	});
});
