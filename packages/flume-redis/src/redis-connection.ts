import { createClient, ErrorReply, RESP_TYPES, RedisClientType } from "redis";

const READING_TYPE_MAPPING = { [RESP_TYPES.BLOB_STRING]: Buffer };

export type RedisConnection = RedisClientType<
	Record<never, never>,
	Record<never, never>,
	Record<never, never>,
	2
>;

export type RedisReadingConnection = RedisClientType<
	Record<never, never>,
	Record<never, never>,
	Record<never, never>,
	2,
	typeof READING_TYPE_MAPPING
>;

export function openConnection(url: string): RedisConnection {
	const connection = createClient({ url, RESP: 2 });
	// Without a listener, a socket fault is an uncaught 'error' that ends the host process.
	connection.on("error", () => {});
	return connection;
}

export function openReadingConnection(url: string): RedisReadingConnection {
	return openConnection(url).withTypeMapping(READING_TYPE_MAPPING);
}

export function isErrorCode(error: unknown, code: string): boolean {
	return error instanceof ErrorReply && error.message.split(" ", 1)[0] === code;
}
