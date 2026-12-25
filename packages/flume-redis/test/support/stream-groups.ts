import { RedisClient } from "./redis-client";

export async function streamGroups(
	client: RedisClient,
	stream: string,
): Promise<readonly string[]> {
	try {
		const groups = await client.xInfoGroups(stream);

		return groups.map(({ name }) => String(name));
	} catch (cause) {
		const existing = await client.exists(stream);
		if (existing === 1) throw cause;

		return [];
	}
}
