import { Flume } from "@joaofnds/flume";
import { DeliveryGaps, NO_GAP } from "./delivery-gaps";

export function deliveryGapsOf(app: Flume, subscription: string): DeliveryGaps {
	const gaps = app
		.status()
		.gaps.find((entry) => entry.subscription === subscription);

	return {
		neverDelivered: gaps?.neverDelivered ?? NO_GAP,
		removedWhilePending: gaps?.removedWhilePending ?? NO_GAP,
	};
}
