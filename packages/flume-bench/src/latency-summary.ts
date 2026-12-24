export interface LatencySummary {
	readonly p50: number;
	readonly p99: number;
	readonly max: number;
}

/** The nearest-rank percentiles, so each one is a latency that was measured, to a tenth of a millisecond. */
export function latencySummary(latenciesMs: readonly number[]): LatencySummary {
	const sorted = latenciesMs.toSorted((a, b) => a - b);
	const at = (share: number) =>
		Math.round(sorted[Math.ceil(share * sorted.length) - 1] * 10) / 10;

	return { p50: at(0.5), p99: at(0.99), max: at(1) };
}
