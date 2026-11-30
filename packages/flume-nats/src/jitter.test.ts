import { describe, expect, it } from "bun:test";
import { jittered } from "./jitter";

describe(jittered, () => {
	it.each([
		[0, 1000],
		[0.5, 900],
		[0.999_999, 800],
	])("maps a sample of %p to %pms of a 1000ms pause", (sample, expected) => {
		expect(jittered(1000, sample)).toBe(expected);
	});
});
