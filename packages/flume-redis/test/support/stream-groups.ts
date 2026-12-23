import { RedisClient } from "./redis-client";

export async function streamGroups(
	client: RedisClient,
	stream: string,
): Promise<readonly string[]> {
	try {
		const groups = await client.xInfoGroups(stream);

		return groups.map(({ name }) => String(name));
	} catch (cause) {
		if ((await client.exists(stream)) === 1) throw cause;

		return [];
	}
}
