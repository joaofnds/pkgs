import { SystemClock } from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";

/** Resolves once a request waits on the clock to be sent again. */
export function sendingAgainOn(clock: FakeClock): Promise<void> {
	return pollUntil(
		"the request waits to be sent again",
		() => clock.pendingTimers === 1,
		1_000,
		new SystemClock(),
	);
}
