import { Clock } from "@joaofnds/flume";

import { FaultProxy } from "./fault-proxy";
import { pollUntil } from "./poll-until";

const LOST_WITHIN_MS = 5_000;

export async function cutOff(
	proxy: FaultProxy,
	connected: () => boolean,
	clock: Clock,
): Promise<void> {
	proxy.refuseNew();
	proxy.sever();

	await pollUntil(
		"the connection is lost",
		() => !connected(),
		LOST_WITHIN_MS,
		clock,
	);
}
