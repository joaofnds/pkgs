import { RedisConnection } from "../../src/redis-connection";
import { intercepting } from "../intercepting";

export function beforeFirst(
	connection: RedisConnection,
	command: keyof RedisConnection & string,
	action: () => Promise<unknown>,
): RedisConnection {
	let ran = false;
	return intercepting(connection, command, async (original, ...args) => {
		if (!ran) {
			ran = true;
			await action();
		}
		return original(...args);
	});
}
