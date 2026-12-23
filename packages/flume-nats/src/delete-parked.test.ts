import { describe, expect, it } from "bun:test";
import { deleteParked } from "./delete-parked";
import { streamsFailingDeletes } from "./test-support/streams-failing-deletes";

const deleteFailure = new Error("the delete timed out");

describe(deleteParked, () => {
	it("resolves when its delete fails but the entry is gone", async () => {
		const parking = streamsFailingDeletes(deleteFailure, async () => null);

		await deleteParked(parking, "parking", 7);
	});

	it("rejects with the delete's failure when the check that follows fails too", async () => {
		const parking = streamsFailingDeletes(deleteFailure, async () => {
			throw new Error("the check timed out");
		});

		const rejection = await deleteParked(parking, "parking", 7).catch(
			(error) => error,
		);

		expect(rejection).toBe(deleteFailure);
	});
});
