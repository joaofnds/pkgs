import { describe, expect, it } from "bun:test";
import { heapAfterCollection } from "./support/heap-after-collection";

const GARBAGE_BYTES = 64 * 1024 * 1024;

describe(heapAfterCollection, () => {
	it("leaves out what nothing references any more", () => {
		const before = heapAfterCollection();
		let _garbage: readonly string[] | undefined = Array.from(
			{ length: GARBAGE_BYTES / 1024 },
			(_, index) => `${index}`.padEnd(1024, "x"),
		);
		_garbage = undefined;

		const after = heapAfterCollection();

		expect(after - before).toBeLessThan(GARBAGE_BYTES / 2);
	});
});
