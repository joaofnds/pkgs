import { RedisClientOptions } from "redis";
import { RedisCommandLane } from "../../src/redis-command-lane";
import { systemTimer } from "../../src/system-timer";

export function testCommandLane(
	options: RedisClientOptions,
	maxCount: number,
	timeoutMs: number,
) {
	return new RedisCommandLane(
		options,
		maxCount,
		timeoutMs,
		(client) => client.sendCommand(["PING"]),
		systemTimer,
	);
}
