import { RedisConnection } from "../../src/redis-connection";
import { intercepting } from "../intercepting";

export function deletingBeforeGroupsRead(
	connection: RedisConnection,
	stream: string,
): RedisConnection {
	return intercepting(connection, "xInfoGroups", async (original, key) => {
		if (key === stream) await connection.del(stream);
		return original(key);
	});
}
