import { GapTotals } from "@joaofnds/flume/adapter";

import { exact } from "./exact";

export const NO_GAPS: GapTotals = {
	neverDelivered: exact(0),
	removedWhilePending: exact(0),
	unknown: 0,
};
