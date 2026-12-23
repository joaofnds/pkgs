import { maxmemoryNear } from "./maxmemory-near";
import { RedisClient } from "./redis-client";
import { serverConfig } from "./server-config";
import { usedMemory } from "./used-memory";

export async function memoryNearMaxmemory(
	client: RedisClient,
): Promise<AsyncDisposable> {
	const used = await usedMemory(client);

	return serverConfig(client, {
		maxmemory: String(maxmemoryNear(used)),
		"maxmemory-policy": "noeviction",
	});
}
