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

	it("pauses until the I/O that was due is done", async () => {
		let isDone = false;
		setImmediate(() => {
			isDone = true;
		});

		await timers.pauseForIO();

		expect(isDone).toBe(true);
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
