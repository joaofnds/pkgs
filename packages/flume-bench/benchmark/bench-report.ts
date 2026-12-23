export interface LatencySummary {
	readonly count: number;
	readonly p50: number;
	readonly p95: number;
	readonly p99: number;
}

export function latencySummary(values: readonly number[]): LatencySummary {
	return {
		count: values.length,
		p50: percentile(values, 0.5),
		p95: percentile(values, 0.95),
		p99: percentile(values, 0.99),
	};
}

function percentile(values: readonly number[], quantile: number): number {
	if (values.length === 0) return Number.NaN;

	const sorted = values.toSorted((a, b) => a - b);
	const rank = quantile * (sorted.length - 1);
	const below = Math.floor(rank);
	const above = Math.ceil(rank);
	if (below === above) return sorted[below];

	return sorted[below] + (sorted[above] - sorted[below]) * (rank - below);
}
