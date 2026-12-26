import { Clock, Random } from "@joaofnds/flume";
import { createClient, RedisClientType, RESP_TYPES } from "redis";

import { REDELIVERY_CHECK_PERIOD_MS } from "./redelivery-check";
import { LinkedConnection, RedisLink } from "./redis-link";
import { isCredentialRefusal } from "./reply-codes";

export const SOCKET_TIMEOUT_MS = 10_000;
export const READ_SOCKET_TIMEOUT_MS =
	REDELIVERY_CHECK_PERIOD_MS + SOCKET_TIMEOUT_MS;

export const BINARY_REPLIES = { [RESP_TYPES.BLOB_STRING]: Buffer };

const ENTRY_REPLIES = { ...BINARY_REPLIES, [RESP_TYPES.MAP]: Array };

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
	typeof ENTRY_REPLIES
>;

export interface ConnectionSettings {
	readonly url: string;
	readonly name: string;
	readonly clock: Clock;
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
			ENTRY_REPLIES,
		),
		settings,
		READ_SOCKET_TIMEOUT_MS,
	);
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
	{ name, clock, random }: ConnectionSettings,
	answerWithinMs: number,
): RedisLink<Connection> {
	return new RedisLink({
		connection,
		name,
		clock,
		random,
		answerWithinMs,
		isPermanent: isCredentialRefusal,
	});
}
