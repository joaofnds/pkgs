import { GapCount } from "@joaofnds/flume";

export interface DeliveryGaps {
	readonly neverDelivered: GapCount;
	readonly removedWhilePending: GapCount;
}

export const NO_GAP: GapCount = { count: 0, bound: "exact" };
