import { RedisConnection } from "../../src/redis-connection";
import { intercepting } from "../intercepting";

export function settlingAround(
	connection: RedisConnection,
	settle: () => Promise<unknown>,
	moment: {
		readonly command: "watch" | "xRange";
		readonly key: string;
		readonly when: "before" | "after";
	},
): RedisConnection {
	return intercepting(connection, moment.command, async (original, ...args) => {
		if (args[0] !== moment.key) return original(...args);

		if (moment.when === "before") await settle();
		const reply = await original(...args);

		if (moment.when === "after") await settle();

		return reply;
	});
}
