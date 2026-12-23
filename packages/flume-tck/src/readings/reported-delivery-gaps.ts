import { GapCount, GapObservation } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { DeliveryGaps } from "./delivery-gaps";

export function reportedDeliveryGaps(
	probes: readonly FakeProbe[],
	subscription: string,
): DeliveryGaps {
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
