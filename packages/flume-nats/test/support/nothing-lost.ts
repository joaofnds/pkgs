import { GapTotals } from "@joaofnds/flume/adapter";

export const NOTHING: GapTotals = {
	neverDelivered: { count: 0, bound: "exact" },
	removedWhilePending: { count: 0, bound: "exact" },
	unknown: 0,
};
