import { GapObservation } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { GapCount, GapTotals } from "./gap-totals";

export function reportedGapTotals(
	probes: readonly FakeProbe[],
	subscription: string,
): GapTotals {
	const gaps = probes
		.flatMap((probe) => probe.gapCalls)
		.filter((gap) => gap.subscription === subscription);

	return {
		neverDelivered: summed(
			gaps.filter(({ cause }) => cause === "never-delivered"),
		),
		removedWhilePending: summed(
			gaps.filter(({ cause }) => cause === "removed-while-pending"),
		),
	};
}

function summed(gaps: readonly GapObservation[]): GapCount {
	return {
		count: gaps.reduce((sum, { count }) => sum + count, 0),
		bound: gaps.some(({ bound }) => bound === "atMost") ? "atMost" : "exact",
	};
}
