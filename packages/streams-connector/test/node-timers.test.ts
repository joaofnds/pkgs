import { describe, expect, it } from "bun:test";

import { NodeTimers } from "../src/node-timers";
import { StubRandom } from "./stub-random";

describe(NodeTimers, () => {
	const timers = new NodeTimers(new StubRandom(0.5));

	it("settles once the time has passed", async () => {
		const signal = new AbortController().signal;

		expect(await timers.pause(1, signal)).toBeUndefined();
	});

	it("lengthens a pause before a retry by the fraction drawn", async () => {
		const signal = new AbortController().signal;
		const startedAt = performance.now();

		await timers.pauseBeforeRetry(20, signal);

		expect(performance.now() - startedAt).toBeGreaterThan(28);
	});

	it("moves its time on during a pause", async () => {
		const signal = new AbortController().signal;
		const startedAt = timers.now();

		await timers.pause(20, signal);

		expect(timers.now() - startedAt).toBeGreaterThan(18);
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
