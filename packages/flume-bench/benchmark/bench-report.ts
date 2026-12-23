function percentile(values: number[], q: number): number {
	if (values.length === 0) return Number.NaN;

	const sorted = values.toSorted((a, b) => a - b);
	const rank = q * (sorted.length - 1);
	const lo = Math.floor(rank);
	const hi = Math.ceil(rank);
	if (lo === hi) return sorted[lo];

	return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

export function latencySummary(values: number[]) {
	return {
		count: values.length,
		p50: percentile(values, 0.5),
		p95: percentile(values, 0.95),
		p99: percentile(values, 0.99),
	};
}
