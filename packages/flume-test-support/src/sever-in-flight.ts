import { Clock } from "@joaofnds/flume";
import { FaultProxy } from "./fault-proxy";
import { RequestsInFlight, untilInFlight } from "./requests-in-flight";

/** Closes every live connection through `proxy` while emits and acknowledgements wait on an answer. It holds the traffic both ways until enough of both wait, as a failing link does before it drops, so none of them can be answered before the connections close. */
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
