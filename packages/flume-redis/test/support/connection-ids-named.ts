import { RedisClient } from "./redis-reads";

/** The server's id of each connection that gave itself `name`. */
export async function connectionIdsNamed(
	inspector: RedisClient,
	name: string,
): Promise<number[]> {
	const clients = await inspector.clientList();
	return clients.filter((client) => client.name === name).map(({ id }) => id);
}
