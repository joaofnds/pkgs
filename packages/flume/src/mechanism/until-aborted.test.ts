import { describe, expect, it } from "bun:test";

import { nextTurn } from "../test-support/next-turn";
import { rejectionOf } from "../test-support/rejection-of";
import { untilAborted } from "./until-aborted";

describe(untilAborted, () => {
	it("settles as the work settles", async () => {
		const controller = new AbortController();

		expect(await untilAborted(Promise.resolve("done"), controller.signal)).toBe(
			"done",
		);
	});

	describe("when the signal aborts first", () => {
		it("rejects with the signal's reason", async () => {
			const controller = new AbortController();
			const reason = new Error("gave up");
			const waiting = rejectionOf(
				untilAborted(new Promise<never>(() => {}), controller.signal),
			);

			controller.abort(reason);

			expect(await waiting).toBe(reason);
		});
	});

	describe("when the work fails after a signal already aborted", () => {
		it("leaves no rejection unhandled", async () => {
			const work = Promise.withResolvers<void>();
			const reason = new Error("gave up");
			const waiting = rejectionOf(
				untilAborted(work.promise, AbortSignal.abort(reason)),
			);

			work.reject(new Error("refused"));
			await nextTurn();

			expect(await waiting).toBe(reason);
		});
	});

	describe("when the signal has aborted already", () => {
		it("rejects at once with its reason", async () => {
			const reason = new Error("gave up");

			expect(
				await rejectionOf(
					untilAborted(Promise.resolve("done"), AbortSignal.abort(reason)),
				),
			).toBe(reason);
		});
	});

	describe("when the work fails", () => {
		it("rejects with its failure", async () => {
			const failure = new Error("refused");

			expect(
				await rejectionOf(
					untilAborted(Promise.reject(failure), new AbortController().signal),
				),
			).toBe(failure);
		});
	});
});
