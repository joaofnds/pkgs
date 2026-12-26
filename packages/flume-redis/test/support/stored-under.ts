import { Topic } from "@joaofnds/flume";

import { InspectedServer } from "./inspected-server";
import { RedisClient } from "./redis-client";

export async function storedUnder(
	server: InspectedServer,
	topic: Topic,
): Promise<[string, unknown][]> {
	const keys = await server.keysOf(topic);
	return Promise.all(
		keys.map(async (key): Promise<[string, unknown]> => [
			key,
			await contentsOf(server.client, key),
		]),
	);
}

async function contentsOf(client: RedisClient, key: string): Promise<unknown> {
	const type = await client.type(key);
	if (type === "string") return client.get(key);

	if (type === "set") {
		const members = await client.sMembers(key);
		return members.sort();
	}

	if (type === "stream") {
		const groups = await client.xInfoGroups(key);
		return groups.map(({ name }) => name).sort();
	}

	return type;
}
