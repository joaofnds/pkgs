import { describe, expect, it } from "bun:test";
import { NodeTimers } from "../src/node-timers";

describe(NodeTimers, () => {
	const timers = new NodeTimers();

	it("settles once the time has passed", async () => {
		const { signal } = new AbortController();

		expect(await timers.pause(1, signal)).toBeUndefined();
	});

	it("spreads the retries of callers that failed together", async () => {
		const { signal } = new AbortController();
		const callers = Array.from({ length: 50 });

		const retriedAt = await Promise.all(
			callers.map(() =>
				timers.pauseBeforeRetry(20, signal).then(() => performance.now()),
			),
		);

		const spread = Math.max(...retriedAt) - Math.min(...retriedAt);
		expect(spread).toBeGreaterThan(10);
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
