import { LatencySummary, latencySummary } from "../benchmark/bench-report";

const SAMPLES = 3;
const BATCH = 100;
const BATCHES = 2000;
const BATCHED_WARMUP = 100_000;

interface Range {
	readonly min: number;
	readonly max: number;
}

export interface Spread {
	readonly samples: readonly LatencySummary[];
	readonly p50: Range;
	readonly p95: Range;
	readonly p99: Range;
}

export interface TimedRuns {
	readonly warmup: number;
	readonly count: number;
}

export async function awaitedMicros(
	{ warmup, count }: TimedRuns,
	operation: () => Promise<unknown>,
): Promise<Spread> {
	const samples: LatencySummary[] = [];

	for (let run = 0; run < warmup; run += 1) await operation();
	for (let sample = 0; sample < SAMPLES; sample += 1) {
		const durations: number[] = [];

		for (let run = 0; run < count; run += 1) {
			const start = performance.now();

			await operation();
			durations.push((performance.now() - start) * 1000);
		}
		samples.push(latencySummary(durations));
	}

	return spread(samples);
}

/** Times `operation` a batch at a time, since one run is shorter than the clock can tell, and folds its results into a value it reads, since the engine drops work whose result nothing reads. */
export function batchedNanos(operation: () => number): Spread {
	const samples: LatencySummary[] = [];
	let folded = 0;

	for (let run = 0; run < BATCHED_WARMUP; run += 1) folded ^= operation();
	for (let sample = 0; sample < SAMPLES; sample += 1) {
		const durations: number[] = [];

		for (let batch = 0; batch < BATCHES; batch += 1) {
			const start = performance.now();

			for (let run = 0; run < BATCH; run += 1) folded ^= operation();
			durations.push(((performance.now() - start) * 1e6) / BATCH);
		}
		samples.push(latencySummary(durations));
	}

	if (!Number.isInteger(folded))
		throw new Error("a timed operation returned no integer");

	return spread(samples);
}

function spread(samples: readonly LatencySummary[]): Spread {
	return {
		samples,
		p50: rangeOf(samples.map(({ p50 }) => p50)),
		p95: rangeOf(samples.map(({ p95 }) => p95)),
		p99: rangeOf(samples.map(({ p99 }) => p99)),
	};
}

function rangeOf(values: readonly number[]): Range {
	return { min: Math.min(...values), max: Math.max(...values) };
}
