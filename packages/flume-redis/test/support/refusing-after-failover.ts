import { Clock, Flume } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";

import { FailoverServers } from "./failover-servers";
import { refusedWithin } from "./refused-within";

export const GUARD_READS_PROMOTED_WITHIN_MS = 30_000;

export async function refusingAfterFailover(
	servers: FailoverServers,
	{ flume, topic }: { readonly flume: Flume; readonly topic: string },
	clock: Clock,
): Promise<void> {
	const promotedMaxmemory = await servers.fillMemory();

	await servers.failOver({ outageMs: 0 });
	await pollUntil(
		"the guard reads the promoted replica's memory",
		() => flume.status().memory?.maxBytes === promotedMaxmemory,
		GUARD_READS_PROMOTED_WITHIN_MS,
		clock,
	);
	await refusedWithin(flume, { topic, reason: "memory" }, clock);
}
