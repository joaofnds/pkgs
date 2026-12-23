import { maxmemoryNear } from "./maxmemory-near";
import { RestartableRedis } from "./restartable-redis";
import { usedMemory } from "./used-memory";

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
			maxmemory: String(maxmemoryNear(await usedMemory(client))),
			"maxmemory-policy": "noeviction",
		});
		await client.configRewrite();
		await client.sendCommand(["SAVE"]);
	});
}
