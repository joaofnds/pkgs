import { RedisConnection } from "../../src/redis-connection";
import { intercepting } from "../intercepting";

/** Holds the connection's first read of a stream's groups until `release`, and resolves `reached` once that read is held. */
export function heldAtGroupsRead(connection: RedisConnection): {
	readonly connection: RedisConnection;
	readonly reached: Promise<void>;
	readonly release: () => void;
} {
	const reached = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let held = false;

	return {
		reached: reached.promise,
		release: () => released.resolve(),
		connection: intercepting(
			connection,
			"xInfoGroups",
			async (original, ...args) => {
				if (!held) {
					held = true;
					reached.resolve();
					await released.promise;
				}
				return original(...args);
			},
		),
	};
}
