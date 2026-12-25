import {
	Broker,
	ParkedEntry,
	ParkingPage,
	SubscriptionAddress,
} from "@joaofnds/flume/adapter";

export function parkingListed(
	broker: Broker,
	subscription: SubscriptionAddress,
	page: ParkingPage,
): Promise<readonly ParkedEntry[]> {
	return broker.parking.list(subscription, page, new AbortController().signal);
}
