import { RedisConnection } from "../../src/redis-connection";
import { beforeFirst } from "./before-first";

/** Deletes `key` just before the connection's first `command`, as a retire on another instance would. */
export function deletingBefore(
	connection: RedisConnection,
	command: keyof RedisConnection & string,
	key: string,
): RedisConnection {
	return beforeFirst(connection, command, () => connection.del(key));
}
