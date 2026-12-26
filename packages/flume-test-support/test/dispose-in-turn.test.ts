import { describe, expect, it } from "bun:test";

import { disposeInTurn, rejectionOf } from "../src/index";

describe(disposeInTurn, () => {
	it("disposes each resource in the order it was given", async () => {
		const disposed: string[] = [];

		await disposeInTurn(
			{
				[Symbol.asyncDispose]: async () => {
					disposed.push("first");
				},
			},
			{
				[Symbol.asyncDispose]: async () => {
					disposed.push("second");
				},
			},
		);

		expect(disposed).toEqual(["first", "second"]);
	});

	describe("when an earlier resource fails to dispose", () => {
		it("disposes the others all the same, then rejects with the failure", async () => {
			const failure = new Error("the first would not close");
			const disposed: string[] = [];

			const rejection = await rejectionOf(
				disposeInTurn(
					{ [Symbol.asyncDispose]: () => Promise.reject(failure) },
					{
						[Symbol.asyncDispose]: async () => {
							disposed.push("second");
						},
					},
				),
			);

			expect({ rejection, disposed }).toEqual({
				rejection: failure,
				disposed: ["second"],
			});
		});
	});
});
