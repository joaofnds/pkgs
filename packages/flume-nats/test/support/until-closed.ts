import { SystemClock } from "@joaofnds/flume";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";

const systemClock = new SystemClock();

export function untilClosed(proxy: FaultProxy): Promise<void> {
	return pollUntil(
		"every connection through the proxy closes",
		() => proxy.activeConnections === 0,
		5_000,
		systemClock,
	);
}
