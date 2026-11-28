import { InvalidFlumeConfigurationError } from "@joaofnds/flume";
import { FetchMessages } from "@nats-io/jetstream";

export const IDLE_HEARTBEAT_MS = 15_000;

export const minimumFetchExpiresMs = 1000;

export function pullHeartbeatMs(expires: number): number {
	return Math.floor(expires / 2);
}

export function fetchOptionsFor(
	count: number,
	heartbeat: number,
	maxWaitMs: number,
) {
	const expires = Math.min(2 * heartbeat, maxWaitMs);
	if (expires < minimumFetchExpiresMs)
		throw new InvalidFlumeConfigurationError(
			"nats.pull.expires",
			"at least 1000 ms within the lease after execution, settlement and scheduling",
		);
	return {
		max_messages: count,
		expires,
		idle_heartbeat: pullHeartbeatMs(expires),
		bind: true,
	} satisfies FetchMessages;
}
