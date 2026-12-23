import { GapTotals } from "@joaofnds/flume";

export const NOTHING: GapTotals = {
	neverDelivered: { count: 0, bound: "exact" },
	removedWhilePending: { count: 0, bound: "exact" },
	unknown: 0,
};
