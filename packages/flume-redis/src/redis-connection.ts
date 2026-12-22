import {
	Random,
	reconnectDelayMs,
	SystemClock,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import { createClient, ErrorReply, RESP_TYPES, RedisClientType } from "redis";
import { RedisLiveness } from "./redis-liveness";

export const READ_BLOCK_MS = 5_000;
const SOCKET_TIMEOUT_MS = 10_000;
export const READ_SOCKET_TIMEOUT_MS = READ_BLOCK_MS + SOCKET_TIMEOUT_MS;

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

export function createConnection(
	settings: ConnectionSettings,
): RedisConnection {
	return configuredClient(settings, SOCKET_TIMEOUT_MS);
}

export function createReadingConnection(
	settings: ConnectionSettings,
): RedisReadingConnection {
	return configuredClient(settings, READ_SOCKET_TIMEOUT_MS).withTypeMapping(
		READING_TYPE_MAPPING,
	);
}

const PERMANENT_REPLIES: ReadonlySet<string> = new Set([
	"NOPERM",
	"NOGROUP",
	"WRONGTYPE",
	"OOM",
]);

export function isErrorCode(error: unknown, code: string): boolean {
	return error instanceof ErrorReply && replyCode(error) === code;
}

/** The reply to a read of a stream's info or groups once the stream is gone, which carries no code of its own. */
export function isNoSuchKey(error: unknown): boolean {
	return error instanceof ErrorReply && error.message === "ERR no such key";
}

/** The groups of `stream`, none once a retire has deleted it. */
export async function groupsOf(
	connection: RedisConnection,
	stream: string,
): Promise<Awaited<ReturnType<RedisConnection["xInfoGroups"]>>> {
	try {
		return await connection.xInfoGroups(stream);
	} catch (cause) {
		if (isNoSuchKey(cause)) return [];
		throw cause;
	}
}

export async function refusedForMemory<T>(write: () => Promise<T>): Promise<T> {
	try {
		return await write();
	} catch (cause) {
		if (isErrorCode(cause, "OOM"))
			throw new TopologyWriteRefusedError("memory", cause);
		throw cause;
	}
}

export function isPermanentReply(error: unknown): boolean {
	return error instanceof ErrorReply && PERMANENT_REPLIES.has(replyCode(error));
}

function replyCode(error: ErrorReply): string {
	return error.message.split(" ", 1)[0] ?? "";
}

function configuredClient(
	{ url, name, random }: ConnectionSettings,
	socketTimeout: number,
): RedisConnection {
	const connection = createClient({
		url,
		name,
		RESP: 2,
		disableOfflineQueue: true,
		socket: {
			socketTimeout,
			reconnectStrategy: (retries) => reconnectDelayMs(random, retries),
		},
	});
	// Without a listener, a socket fault is an uncaught 'error' that ends the host process.
	connection.on("error", () => {});
	new RedisLiveness({
		connection,
		clock: new SystemClock(),
		answerWithinMs: socketTimeout,
	}).watch();

	return connection;
}
