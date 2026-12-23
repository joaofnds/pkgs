import { SystemClock } from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";

const systemClock = new SystemClock();

export function untilWaitingPast(
	idleTimers: number,
	clock: FakeClock,
): Promise<void> {
	return pollUntil(
		"the broker waits to repeat its request",
		() => clock.pendingTimers > idleTimers,
		10_000,
		systemClock,
	);
}
