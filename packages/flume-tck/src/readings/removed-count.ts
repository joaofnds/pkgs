import { DeliveryGaps } from "./delivery-gaps";

export function removedCount({
	neverDelivered,
	removedWhilePending,
}: DeliveryGaps): number {
	return neverDelivered.count + removedWhilePending.count;
}
