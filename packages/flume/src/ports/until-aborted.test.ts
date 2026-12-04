import { describe, expect, it } from "bun:test";
import { rejectionOf } from "../test-support/rejection-of";
import { untilAborted } from "./until-aborted";

describe(untilAborted, () => {
	it("settles as the work settles", async () => {
		const controller = new AbortController();

		expect(await untilAborted(Promise.resolve("done"), controller.signal)).toBe(
			"done",
		);
	});

	it("rejects with the signal's reason when the signal aborts first", async () => {
		const controller = new AbortController();
		const reason = new Error("gave up");
		const waiting = rejectionOf(
			untilAborted(new Promise<never>(() => {}), controller.signal),
		);

		controller.abort(reason);

		expect(await waiting).toBe(reason);
	});

	it("rejects at once with the reason of a signal already aborted", async () => {
		const reason = new Error("gave up");

		expect(
			await rejectionOf(
				untilAborted(Promise.resolve("done"), AbortSignal.abort(reason)),
			),
		).toBe(reason);
	});

	it("rejects with the work's own failure", async () => {
		const failure = new Error("refused");

		expect(
			await rejectionOf(
				untilAborted(Promise.reject(failure), new AbortController().signal),
			),
		).toBe(failure);
	});
});
