import { describe, expect, it } from "bun:test";

import { rejectionOf } from "../test-support/rejection-of";
import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { InFlightWork } from "./in-flight-work";

describe(InFlightWork, () => {
	it("is drained once the work it tracks has ended", async () => {
		const running = Promise.withResolvers<void>();
		const work = new InFlightWork();
		void work.track(running.promise);
		const drained = work.drained(new AbortController().signal);

		running.resolve();

		expect(await settlesWithinATurn(drained)).toBe(true);
	});

	it("is not drained while the work it tracks runs", async () => {
		const work = new InFlightWork();
		void work.track(new Promise(() => {}));

		const drained = work.drained(new AbortController().signal);

		expect(await settlesWithinATurn(drained)).toBe(false);
	});

	describe("when the signal has aborted already", () => {
		const reason = new Error("stop deadline passed");

		it("is drained when no work runs", async () => {
			const work = new InFlightWork();
			await work.track(Promise.resolve());

			const drained = work.drained(AbortSignal.abort(reason));

			expect(await settlesWithinATurn(drained)).toBe(true);
		});

		it("rejects with the signal's reason while work runs", async () => {
			const work = new InFlightWork();
			void work.track(new Promise(() => {}));

			const drained = work.drained(AbortSignal.abort(reason));

			expect(await rejectionOf(drained)).toBe(reason);
		});
	});
});
