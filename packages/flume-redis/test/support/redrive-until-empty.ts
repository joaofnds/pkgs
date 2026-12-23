import { Broker, SubscriptionAddress } from "@joaofnds/flume";
import { frameMover } from "@joaofnds/flume-test-support";

export async function redriveUntilEmpty(
	broker: Broker,
	subscription: SubscriptionAddress,
): Promise<void> {
	let moved: number;

	do {
		({ moved } = await broker.parking.redrive(
			subscription,
			{ limit: 2 },
			frameMover,
			new AbortController().signal,
		));
	} while (moved > 0);
}
