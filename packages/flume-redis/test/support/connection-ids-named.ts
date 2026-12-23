import { RedisClient } from "./redis-reads";

export async function connectionIdsNamed(
	inspector: RedisClient,
	name: string,
): Promise<number[]> {
	const clients = await inspector.clientList();
	return clients.filter((client) => client.name === name).map(({ id }) => id);
}
