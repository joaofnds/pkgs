import { describe, expect, it } from "bun:test";
import { allocateGarbage } from "@joaofnds/flume-test-support";
import { heapAfterCollection } from "./support/heap-after-collection";

const GARBAGE_BYTES = 64 * 1024 * 1024;

describe(heapAfterCollection, () => {
	it("leaves out what nothing references any more", () => {
		const before = heapAfterCollection();
		allocateGarbage(GARBAGE_BYTES);

		const after = heapAfterCollection();

		expect(after - before).toBeLessThan(GARBAGE_BYTES / 2);
	});
});
