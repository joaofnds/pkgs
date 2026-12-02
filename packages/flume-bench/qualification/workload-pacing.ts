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

export type OfferMark = {
	readonly at: number;
	readonly cpuMs: number;
	readonly runQueueMs?: number;
};

export type GcPause = { readonly at: number; readonly ms: number };

export function offerStalls({
	marks,
	gcPauses,
	limit,
}: {
	marks: readonly OfferMark[];
	gcPauses?: readonly GcPause[];
	limit: number;
}) {
	const gaps = marks.slice(1).map((mark, i) => {
		const previous = marks[i];
		return {
			offer: i + 1,
			...gap(previous, mark, gcPauses),
		};
	});
	const longest = gaps.sort((a, b) => b.wallMs - a.wallMs).slice(0, limit);
	const first = marks[0],
		last = marks.at(-1);
	if (!first || !last)
		return { wallMs: 0, cpuMs: 0, ...(gcPauses && { gcMs: 0 }), longest };

	return { ...gap(first, last, gcPauses), longest };
}

function gap(
	from: OfferMark,
	to: OfferMark,
	gcPauses: readonly GcPause[] | undefined,
) {
	return {
		wallMs: to.at - from.at,
		cpuMs: to.cpuMs - from.cpuMs,
		...(from.runQueueMs !== undefined &&
			to.runQueueMs !== undefined && {
				runQueueMs: to.runQueueMs - from.runQueueMs,
			}),
		...(gcPauses && { gcMs: pausedMs(gcPauses, from.at, to.at) }),
	};
}

function pausedMs(gcPauses: readonly GcPause[], from: number, to: number) {
	return gcPauses.reduce((sum, pause) => {
		const overlap =
			Math.min(to, pause.at + pause.ms) - Math.max(from, pause.at);
		return sum + Math.max(0, overlap);
	}, 0);
}

export async function waitUntil(
	due: number,
	now: () => number,
	sleep: (ms: number) => Promise<unknown>,
) {
	for (let wait = due - now(); wait > 0; wait = due - now()) await sleep(wait);
}
