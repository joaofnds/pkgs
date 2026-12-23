import {
	Broker,
	ParkingPage,
	RedriveRules,
	SubscriptionAddress,
} from "@joaofnds/flume";
import { frameMover } from "@joaofnds/flume-test-support";

export function redriving(
	broker: Broker,
	subscription: SubscriptionAddress,
	page: ParkingPage,
	rules: RedriveRules = frameMover,
): Promise<unknown> {
	return broker.parking
		.redrive(subscription, page, rules, new AbortController().signal)
		.catch((error: unknown) => error);
}
