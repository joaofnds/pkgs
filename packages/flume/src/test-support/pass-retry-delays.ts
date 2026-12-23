import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";

const LOWEST_RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000];

export async function passRetryDelays(
	clock: FakeClock,
	broker: FakeBroker,
): Promise<void> {
	for (const delayMs of LOWEST_RETRY_DELAYS_MS) {
		clock.advance(delayMs);
		await broker.idle();
	}
}
