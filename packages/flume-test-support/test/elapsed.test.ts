import { describe, expect, it } from "bun:test";
import { FakeClock } from "@joaofnds/flume/testing";
import { elapsed } from "../src/elapsed";

describe(elapsed, () => {
	it("resolves once its time has passed on the clock, and not before", async () => {
		const clock = new FakeClock();
		let resolvedAt: number | undefined;
		elapsed(30, clock).then(() => {
			resolvedAt = clock.monotonicNow();
		});

		clock.advance(29);
		await Promise.resolve();
		const early = resolvedAt;
		clock.advance(1);
		await Promise.resolve();

		expect([early, resolvedAt]).toEqual([undefined, 30]);
	});
});
