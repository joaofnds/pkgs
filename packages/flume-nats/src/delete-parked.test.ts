import { describe, expect, it } from "bun:test";
import { deleteParked, ParkingStreams } from "./delete-parked";

const deleteFailure = new Error("the delete timed out");

function streams(check: () => Promise<null>): ParkingStreams {
	return {
		deleteMessage: async () => {
			throw deleteFailure;
		},
		getMessage: check,
	};
}

describe(deleteParked, () => {
	it("resolves when its delete fails but the entry is gone", async () => {
		const parking = streams(async () => null);

		await deleteParked(parking, "parking", 7);
	});

	it("rejects with the delete's failure when the check that follows fails too", async () => {
		const parking = streams(async () => {
			throw new Error("the check timed out");
		});

		const rejection = await deleteParked(parking, "parking", 7).catch(
			(error) => error,
		);

		expect(rejection).toBe(deleteFailure);
	});
});
