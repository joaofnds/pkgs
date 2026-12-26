import { describe, expect, it } from "bun:test";

import { rejectionOf } from "@joaofnds/flume-test-support";

import { requireDeleted } from "./stream-groups";
import { StubStreamCheck } from "./test-support/stub-stream-check";

const failure = new Error("the server refused to list the groups");

describe(requireDeleted, () => {
	it("accepts the failure of a command on a stream that is gone", async () => {
		const gone = new StubStreamCheck(async () => 0);

		expect(await requireDeleted(gone, "orders", failure)).toBeUndefined();
	});

	describe("when the stream is still there", () => {
		it("rejects with the command's failure", async () => {
			const present = new StubStreamCheck(async () => 1);

			expect(
				await rejectionOf(requireDeleted(present, "orders", failure)),
			).toBe(failure);
		});
	});

	describe("when the check fails too", () => {
		it("rejects with the command's failure", async () => {
			const unreachable = new StubStreamCheck(async () => {
				throw new Error("the connection closed");
			});

			expect(
				await rejectionOf(requireDeleted(unreachable, "orders", failure)),
			).toBe(failure);
		});
	});
});
