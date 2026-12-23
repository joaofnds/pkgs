import { CountBound } from "@joaofnds/flume";

export interface GapCount {
	readonly count: number;
	readonly bound: CountBound;
}

export interface GapTotals {
	readonly neverDelivered: GapCount;
	readonly removedWhilePending: GapCount;
}

export const NO_GAP: GapCount = { count: 0, bound: "exact" };
