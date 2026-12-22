import {
	Random,
	SystemClock,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import { createClient, ErrorReply, RESP_TYPES, RedisClientType } from "redis";
import { LinkedConnection, RedisLink } from "./redis-link";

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

export function createLink(
	settings: ConnectionSettings,
): RedisLink<RedisConnection> {
	return linkOf(
		configuredClient(settings, SOCKET_TIMEOUT_MS),
		settings,
		SOCKET_TIMEOUT_MS,
	);
}

export function createReadingLink(
	settings: ConnectionSettings,
): RedisLink<RedisReadingConnection> {
	return linkOf(
		configuredClient(settings, READ_SOCKET_TIMEOUT_MS).withTypeMapping(
			READING_TYPE_MAPPING,
		),
		settings,
		READ_SOCKET_TIMEOUT_MS,
	);
}

const PERMANENT_REPLIES: ReadonlySet<string> = new Set([
	"NOPERM",
	"NOGROUP",
	"WRONGTYPE",
	"OOM",
]);

/** The replies to a handshake whose user or password the server does not accept. */
const REFUSED_CREDENTIALS: ReadonlySet<string> = new Set([
	"WRONGPASS",
	"NOAUTH",
	"NOPERM",
]);

export function isErrorCode(error: unknown, code: string): boolean {
	return error instanceof ErrorReply && replyCode(error) === code;
}

/** Tells a read of a deleted stream from one that failed, since the server's reply to it carries no code of its own. */
export async function streamDeleted(
	connection: RedisConnection,
	stream: string,
): Promise<boolean> {
	return (await connection.exists(stream)) === 0;
}

/** The groups of `stream`, none once a retire has deleted it. */
export async function groupsOf(
	connection: RedisConnection,
	stream: string,
): Promise<Awaited<ReturnType<RedisConnection["xInfoGroups"]>>> {
	try {
		return await connection.xInfoGroups(stream);
	} catch (cause) {
		if (await streamDeleted(connection, stream)) return [];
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

function isCredentialRefusal(error: unknown): boolean {
	return (
		error instanceof ErrorReply && REFUSED_CREDENTIALS.has(replyCode(error))
	);
}

function replyCode(error: ErrorReply): string {
	return error.message.split(" ", 1)[0] ?? "";
}

function configuredClient(
	{ url, name }: ConnectionSettings,
	socketTimeout: number,
): RedisConnection {
	return createClient({
		url,
		name,
		RESP: 2,
		disableOfflineQueue: true,
		socket: { socketTimeout, reconnectStrategy: false },
	});
}

function linkOf<Connection extends LinkedConnection>(
	connection: Connection,
	{ name, random }: ConnectionSettings,
	answerWithinMs: number,
): RedisLink<Connection> {
	return new RedisLink({
		connection,
		name,
		clock: new SystemClock(),
		random,
		answerWithinMs,
		isPermanent: isCredentialRefusal,
	});
}
