// Keep catch-up below one eighth of the reference 64-call producer window. This is an
// injection-quality tolerance, measured independently for every phase, including bursts.
export function offerPacing(
	starts: readonly number[],
	start: number,
	rate: number,
	planned: number,
	maxCount: number,
) {
	const intervalMs = 1000 / rate,
		catchUpLimit = Math.floor(maxCount / 8),
		end = start + planned * intervalMs;
	let first = 0,
		maxOffersInInterval = 0,
		maxLagMs = 0,
		maxEarlyMs = 0,
		lateByInterval = 0,
		outsideWindow = 0;
	for (const [i, at] of starts.entries()) {
		const lag = at - (start + i * intervalMs);
		maxLagMs = Math.max(maxLagMs, lag);
		maxEarlyMs = Math.max(maxEarlyMs, -lag);
		if (lag >= intervalMs) lateByInterval++;
		if (at < start || at >= end) outsideWindow++;
		while (first < i && at - starts[first] >= intervalMs) first++;
		maxOffersInInterval = Math.max(maxOffersInInterval, i - first + 1);
	}
	const omitted = planned - starts.length;
	const valid =
		omitted === 0 &&
		outsideWindow === 0 &&
		maxOffersInInterval <= catchUpLimit &&
		maxLagMs <= catchUpLimit * intervalMs &&
		maxEarlyMs <= intervalMs;
	return {
		intervalMs,
		catchUpLimit,
		planned,
		issued: starts.length,
		omitted,
		outsideWindow,
		lateByInterval,
		maxLagMs,
		maxEarlyMs,
		maxOffersInInterval,
		valid,
	};
}

export function measuredCutPacing(
	offerOffsetsMs: readonly number[],
	endMs: number,
	rate: number,
	maxCount: number,
) {
	return {
		startMs: 0,
		endMs,
		offerOffsetsMs,
		...offerPacing(
			offerOffsetsMs,
			0,
			rate,
			Math.ceil(endMs / (1000 / rate)),
			maxCount,
		),
	};
}
