import { SystemClock } from "@joaofnds/flume";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";

const systemClock = new SystemClock();

export function untilDialled(proxy: FaultProxy): Promise<void> {
	return pollUntil(
		"the broker dials",
		() => proxy.connectionsHeld > 0,
		1_000,
		systemClock,
	);
}
