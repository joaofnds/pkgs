import { RedisClient } from "./redis-client";
import { serverConfig } from "./server-config";
import { usedMemory } from "./used-memory";

/** Where memory sits against maxmemory: above the guard's 90%, and far enough below maxmemory that the server still takes writes. */
const NEAR_MAXMEMORY = 0.95;

export async function memoryNearMaxmemory(
	client: RedisClient,
): Promise<AsyncDisposable> {
	const used = await usedMemory(client);

	return serverConfig(client, {
		maxmemory: String(Math.ceil(used / NEAR_MAXMEMORY)),
		"maxmemory-policy": "noeviction",
	});
}
