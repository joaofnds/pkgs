import { RestartableRedis } from "./restartable-redis";
import { usedMemory } from "./used-memory";

/** Where memory sits against maxmemory: above the guard's 90%, with room for what a reload allocates differently. */
const NEAR_MAXMEMORY = 0.95;
/** Enough data that memory after a reload stays near what it was before. */
const FILLER_KEYS = 50_000;

export async function keepMemoryNearMaxmemory(
	server: RestartableRedis,
): Promise<void> {
	await server.withClient(async (client) => {
		await client.sendCommand([
			"DEBUG",
			"POPULATE",
			String(FILLER_KEYS),
			"flume-test-filler",
			"100",
		]);
		await client.configSet({
			maxmemory: String(Math.ceil((await usedMemory(client)) / NEAR_MAXMEMORY)),
			"maxmemory-policy": "noeviction",
		});
		await client.configRewrite();
		await client.sendCommand(["SAVE"]);
	});
}
