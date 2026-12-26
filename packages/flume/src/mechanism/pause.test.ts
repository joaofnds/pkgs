import { describe, expect, it } from "bun:test";
import { getEventListeners } from "node:events";

import { settlesWithinATurn } from "../test-support/settles-within-a-turn";
import { FakeClock } from "../testing/fake-clock";
import { pause } from "./pause";

describe(pause, () => {
	it("waits until the time has passed", async () => {
		const clock = new FakeClock();
		const paused = pause(100, { clock, signals: [] });

		clock.advance(99);

		expect(await settlesWithinATurn(paused)).toBe(false);
	});

	it("resolves once the time has passed", async () => {
		const clock = new FakeClock();
		const paused = pause(100, { clock, signals: [] });

		clock.advance(100);

		expect(await paused).toBeUndefined();
	});

	it("resolves as soon as one of its signals aborts and leaves no timer", async () => {
		const clock = new FakeClock();
		const stopping = new AbortController();
		const paused = pause(100, {
			clock,
			signals: [new AbortController().signal, stopping.signal],
		});

		stopping.abort();
		await paused;

		expect(clock.pendingTimers).toBe(0);
	});

	it("leaves no listener on a signal that outlives it", async () => {
		const clock = new FakeClock();
		const abort = new AbortController();
		const paused = pause(100, { clock, signals: [abort.signal] });

		clock.advance(100);
		await paused;

		expect(getEventListeners(abort.signal, "abort")).toHaveLength(0);
	});

	describe("when a signal has already aborted", () => {
		it("resolves at once", async () => {
			const clock = new FakeClock();

			await pause(100, { clock, signals: [AbortSignal.abort()] });

			expect(clock.pendingTimers).toBe(0);
		});
	});
});
