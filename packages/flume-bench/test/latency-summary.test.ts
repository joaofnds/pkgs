import { describe, expect, it } from "bun:test";

import { latencySummary } from "../src/latency-summary";

describe(latencySummary, () => {
	it("reports the median, the 99th percentile and the slowest of what was measured, in any order", () => {
		const latencies = Array.from({ length: 200 }, (_, index) => 200 - index);

		expect(latencySummary(latencies)).toEqual({ p50: 100, p99: 198, max: 200 });
	});
});
