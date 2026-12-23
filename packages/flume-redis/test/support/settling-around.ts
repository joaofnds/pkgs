import { RedisConnection } from "../../src/redis-connection";
import { intercepting } from "../intercepting";

/**
 * Removes every intent of the topic around one command of each count, as a
 * sweep that settles them would.
 */
export function settlingAround(
	connection: RedisConnection,
	settle: () => Promise<unknown>,
	moment: { command: "watch" | "xRange"; when: "before" | "after" },
): RedisConnection {
	return intercepting(connection, moment.command, async (original, ...args) => {
		if (moment.when === "before") await settle();
		const reply = await original(...args);

		if (moment.when === "after") await settle();

		return reply;
	});
}
