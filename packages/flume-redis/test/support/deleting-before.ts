import { RedisConnection } from "../../src/redis-connection";
import { beforeFirst } from "./before-first";

export function deletingBefore(
	connection: RedisConnection,
	command: keyof RedisConnection & string,
	key: string,
): RedisConnection {
	return beforeFirst(connection, command, () => connection.del(key));
}
