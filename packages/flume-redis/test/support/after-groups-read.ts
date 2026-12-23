import { RedisConnection } from "../../src/redis-connection";
import { intercepting } from "../intercepting";

/** Runs `between` once, after the connection's first read of a stream's groups returns. */
export function afterGroupsRead(
	connection: RedisConnection,
	between: () => Promise<void>,
): RedisConnection {
	let ran = false;
	return intercepting(connection, "xInfoGroups", async (original, ...args) => {
		const reply = await original(...args);

		if (!ran) {
			ran = true;
			await between();
		}

		return reply;
	});
}
