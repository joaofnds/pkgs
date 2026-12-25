import {
	Broker,
	RedriveOutcome,
	SubscriptionAddress,
} from "@joaofnds/flume/adapter";
import { frameMover } from "@joaofnds/flume-test-support";

export async function redriveUntilEmpty(
	broker: Broker,
	subscription: SubscriptionAddress,
): Promise<void> {
	let outcome: RedriveOutcome;
	do {
		outcome = await broker.parking.redrive(
			subscription,
			{ limit: 2 },
			frameMover,
			new AbortController().signal,
		);
	} while (outcome.moved > 0);
}
