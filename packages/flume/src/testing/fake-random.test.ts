import { describe, expect, it } from "bun:test";

import { FakeRandom } from "./fake-random";

describe(FakeRandom, () => {
	it("counts its ids up from one", () => {
		const random = new FakeRandom();

		expect([random.id(), random.id()]).toEqual(["fake-id-1", "fake-id-2"]);
	});

	it("draws bytes that never repeat within one id", () => {
		const random = new FakeRandom();

		expect([...random.bytes(2), ...random.bytes(2)]).toEqual([0, 1, 2, 3]);
	});

	describe("reset", () => {
		it("counts its ids from one again", () => {
			const random = new FakeRandom();
			random.id();

			random.reset();

			expect(random.id()).toBe("fake-id-1");
		});

		it("draws its first bytes again", () => {
			const random = new FakeRandom();
			random.bytes(3);

			random.reset();

			expect(Array.from(random.bytes(2))).toEqual([0, 1]);
		});
	});

	describe("when its fraction is out of range", () => {
		it.each([-0.1, 1, Number.NaN])("refuses %p", (fraction) => {
			expect(() => new FakeRandom(fraction)).toThrow(RangeError);
		});
	});
});
