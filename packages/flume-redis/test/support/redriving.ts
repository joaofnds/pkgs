import {
	Broker,
	ParkingPage,
	RedriveOutcome,
	RedriveRules,
	SubscriptionAddress,
} from "@joaofnds/flume/adapter";
import { frameMover } from "@joaofnds/flume-test-support";

export function redriving(
	broker: Broker,
	subscription: SubscriptionAddress,
	page: ParkingPage,
	rules: RedriveRules = frameMover,
): Promise<RedriveOutcome> {
	return broker.parking.redrive(
		subscription,
		page,
		rules,
		new AbortController().signal,
	);
}
