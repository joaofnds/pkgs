import { beforeEach, describe, expect, it } from "bun:test";
import { NodeTimers } from "../src/node-timers";

describe(NodeTimers, () => {
	const timers = new NodeTimers();

	it("settles once the time has passed", async () => {
		const { signal } = new AbortController();

		expect(await timers.pause(1, signal)).toBeUndefined();
	});

	describe("when many callers pause before a retry", () => {
		const callers = Array.from({ length: 50 });
		let startedAt: number;
		let pauses: Promise<void>[];

		beforeEach(() => {
			const { signal } = new AbortController();
			startedAt = performance.now();
			pauses = callers.map(() => timers.pauseBeforeRetry(20, signal));
		});

		it("lets none retry early", async () => {
			await Promise.race(pauses);

			expect(performance.now() - startedAt).toBeGreaterThan(18);
		});

		it("lets some retry later than others", async () => {
			await Promise.all(pauses);

			expect(performance.now() - startedAt).toBeGreaterThan(30);
		});
	});

	describe("when the signal aborts", () => {
		it("settles at once", async () => {
			const stopping = new AbortController();
			const paused = timers.pause(60_000, stopping.signal);

			stopping.abort();

			expect(await paused).toBeUndefined();
		});
	});
});
