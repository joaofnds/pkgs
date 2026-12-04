import { Random, reconnectDelayMs } from "@joaofnds/flume";
import { createClient, ErrorReply, RESP_TYPES, RedisClientType } from "redis";

export const READ_BLOCK_MS = 5_000;
const SOCKET_TIMEOUT_MS = 10_000;
const PING_INTERVAL_MS = 3_000;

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

export interface ConnectionSettings {
	readonly url: string;
	readonly name: string;
	readonly random: Random;
}

export function openConnection(settings: ConnectionSettings): RedisConnection {
	return dial(settings, SOCKET_TIMEOUT_MS);
}

export function openReadingConnection(
	settings: ConnectionSettings,
): RedisReadingConnection {
	return dial(settings, READ_BLOCK_MS + SOCKET_TIMEOUT_MS).withTypeMapping(
		READING_TYPE_MAPPING,
	);
}

const UNAVAILABLE_REPLIES: ReadonlySet<string> = new Set([
	"LOADING",
	"BUSY",
	"MASTERDOWN",
	"UNBLOCKED",
]);

export function isErrorCode(error: unknown, code: string): boolean {
	return error instanceof ErrorReply && replyCode(error) === code;
}

export function isUnavailableReply(error: unknown): boolean {
	return (
		error instanceof ErrorReply && UNAVAILABLE_REPLIES.has(replyCode(error))
	);
}

function replyCode(error: ErrorReply): string {
	return error.message.split(" ", 1)[0] ?? "";
}

function dial(
	{ url, name, random }: ConnectionSettings,
	socketTimeout: number,
): RedisConnection {
	const connection = createClient({
		url,
		name,
		RESP: 2,
		disableOfflineQueue: true,
		pingInterval: PING_INTERVAL_MS,
		socket: {
			socketTimeout,
			reconnectStrategy: (retries) => reconnectDelayMs(random, retries),
		},
	});
	// Without a listener, a socket fault is an uncaught 'error' that ends the host process.
	connection.on("error", () => {});
	return connection;
}
