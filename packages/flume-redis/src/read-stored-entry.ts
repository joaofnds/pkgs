import { StoredEntry, TopologyReadRefusedError } from "@joaofnds/flume";
import { RESP_TYPES } from "redis";
import { RedisConnection } from "./redis-connection";
import { isErrorCode } from "./reply-codes";

const BINARY_REPLIES = { [RESP_TYPES.BLOB_STRING]: Buffer };
const KEY_OF_ANOTHER_TYPE = Buffer.alloc(0);

/** Reads a record entry key, a key of another type as an entry that does not decode. */
export async function readStoredEntry(
	connection: RedisConnection,
	key: string,
): Promise<StoredEntry> {
	const bytes = await connection
		.withTypeMapping(BINARY_REPLIES)
		.get(key)
		.catch((cause: unknown) => {
			if (isErrorCode(cause, "WRONGTYPE")) return KEY_OF_ANOTHER_TYPE;

			if (isErrorCode(cause, "NOPERM"))
				throw new TopologyReadRefusedError("permission", cause);

			throw cause;
		});
	if (bytes === null) return { kind: "absent" };

	return { kind: "present", bytes };
}
