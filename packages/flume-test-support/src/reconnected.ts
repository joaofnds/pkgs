import { Clock } from "@joaofnds/flume";
import { FaultProxy } from "./fault-proxy";
import { pollUntil } from "./poll-until";

const BACK_WITHIN_MS = 15_000;

export async function reconnected(
	proxy: FaultProxy,
	connected: () => boolean,
	clock: Clock,
): Promise<void> {
	proxy.acceptNew();

	await pollUntil("the connection is back", connected, BACK_WITHIN_MS, clock);
}
