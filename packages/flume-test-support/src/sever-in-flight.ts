import { Clock } from "@joaofnds/flume";

import { FaultProxy } from "./fault-proxy";
import { RequestsInFlight, untilInFlight } from "./requests-in-flight";

export async function severInFlight({
	proxy,
	requests,
	clock,
}: {
	readonly proxy: FaultProxy;
	readonly requests: RequestsInFlight;
	readonly clock: Clock;
}): Promise<void> {
	proxy.stall();
	try {
		await untilInFlight(requests, clock);
		proxy.sever();
	} finally {
		proxy.resume();
	}
}
