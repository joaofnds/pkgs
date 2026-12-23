import { RedisConnection } from "./redis-connection";
import { isErrorCode } from "./reply-codes";

export type KeyClaim = "claimed" | "held" | "out-of-memory";

export interface ClaimedKey {
	readonly key: string;
	readonly holder: string;
	readonly ttlMs: number;
}

export async function claimKey(
	connection: RedisConnection,
	{ key, holder, ttlMs }: ClaimedKey,
): Promise<KeyClaim> {
	try {
		const reply = await connection.set(key, holder, {
			condition: "NX",
			expiration: { type: "PX", value: ttlMs },
		});

		return reply === null ? "held" : "claimed";
	} catch (cause) {
		if (isErrorCode(cause, "OOM")) return "out-of-memory";

		throw cause;
	}
}
