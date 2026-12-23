import { Flume } from "@joaofnds/flume";
import { GapTotals, NO_GAP } from "./gap-totals";

export function gapTotalsOf(app: Flume, subscription: string): GapTotals {
	const gaps = app
		.status()
		.gaps.find((entry) => entry.subscription === subscription);

	return {
		neverDelivered: gaps?.neverDelivered ?? NO_GAP,
		removedWhilePending: gaps?.removedWhilePending ?? NO_GAP,
	};
}
