import { frameMover } from "@joaofnds/flume-test-support";
import { Broker, SubscriptionAddress } from "@joaofnds/flume/adapter";

const unbounded = new AbortController().signal;

export async function movedUntilEmpty(
	broker: Broker,
	subscription: SubscriptionAddress,
): Promise<number> {
	let total = 0;
	while (true) {
		const outcome = await broker.parking.redrive(
			subscription,
			{ limit: 2 },
			frameMover,
			unbounded,
		);
		if (outcome.moved === 0 && outcome.skipped.length === 0) return total;

		total += outcome.moved;
	}
}
