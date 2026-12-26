import { describe, expect, it } from "bun:test";

import { FakeClock } from "@joaofnds/flume/testing";

import { elapsed } from "../src/elapsed";

describe(elapsed, () => {
	it("resolves once its time has passed on the clock, and not before", async () => {
		const clock = new FakeClock();
		const startMs = clock.monotonicNow();
		let resolvedAfterMs: number | undefined;
		elapsed(30, clock).then(() => {
			resolvedAfterMs = clock.monotonicNow() - startMs;
		});

		clock.advance(29);
		await Promise.resolve();
		const early = resolvedAfterMs;
		clock.advance(1);
		await Promise.resolve();

		expect([early, resolvedAfterMs]).toEqual([undefined, 30]);
	});
});
