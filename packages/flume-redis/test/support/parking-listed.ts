import { Broker, ParkingPage, SubscriptionAddress } from "@joaofnds/flume";

export function parkingListed(
	broker: Broker,
	subscription: SubscriptionAddress,
	page: ParkingPage,
): Promise<unknown> {
	return broker.parking
		.list(subscription, page, new AbortController().signal)
		.catch((error: unknown) => error);
}
