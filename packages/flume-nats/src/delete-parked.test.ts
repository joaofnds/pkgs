import { describe, expect, it } from "bun:test";

import { rejectionOf } from "@joaofnds/flume-test-support";

import { deleteParked } from "./delete-parked";
import { streamsFailingDeletes } from "./test-support/streams-failing-deletes";

const deleteFailure = new Error("the delete timed out");

describe(deleteParked, () => {
	describe("when its delete fails but the entry is gone", () => {
		it("resolves", async () => {
			const parking = streamsFailingDeletes(deleteFailure, async () => null);

			expect(await deleteParked(parking, "parking", 7)).toBeUndefined();
		});
	});

	describe("when its delete fails and the entry is still there", () => {
		it("rejects with the delete's failure", async () => {
			const parking = streamsFailingDeletes(deleteFailure, async () => ({}));

			expect(await rejectionOf(deleteParked(parking, "parking", 7))).toBe(
				deleteFailure,
			);
		});
	});

	describe("when the check that follows fails too", () => {
		it("rejects with the delete's failure", async () => {
			const parking = streamsFailingDeletes(deleteFailure, async () => {
				throw new Error("the check timed out");
			});

			expect(await rejectionOf(deleteParked(parking, "parking", 7))).toBe(
				deleteFailure,
			);
		});
	});
});
