import { ConsumerFailureReason } from "@joaofnds/flume";
import {
	createClient,
	RESP_TYPES,
	RedisClientOptions,
	RedisClientType,
	RedisFunctions,
	RedisModules,
	RedisScripts,
} from "redis";
import { connectionFailure } from "./errors";

export type ReadClient = RedisClientType<
	RedisModules,
	RedisFunctions,
	RedisScripts,
	2,
	{ [RESP_TYPES.BLOB_STRING]: typeof Buffer }
>;
export type WriteClient = ReturnType<typeof createWriteClient>;

interface ErrorEmitter {
	on(event: "error", listener: () => void): unknown;
}

// Without this listener a socket fault becomes an uncaught exception that kills the host process.
export function ignoreSocketErrors(client: ErrorEmitter): void {
	client.on("error", () => {});
}

// Pins RESP 2 and maps blob→Buffer for binary-clean reads; node-redis's XINFO GROUPS has no RESP3 transform.
export function createReadClient(options: RedisClientOptions): ReadClient {
	const client = createClient({
		...options,
		RESP: 2,
		disableOfflineQueue: true,
	}).withTypeMapping({
		[RESP_TYPES.BLOB_STRING]: Buffer,
	});
	ignoreSocketErrors(client);

	return client;
}

// RESP 2: XINFO GROUPS has no RESP3 transform in node-redis v6.
export function createWriteClient(options: RedisClientOptions) {
	const client = createClient({
		...options,
		RESP: 2,
		disableOfflineQueue: true,
	});
	ignoreSocketErrors(client);

	return client;
}

interface ConnectingClient {
	connect(): Promise<unknown>;
	destroy(): void;
	on(event: "connect", listener: () => void): unknown;
	on(event: "error", listener: (cause: unknown) => void): unknown;
	off(event: "connect", listener: () => void): unknown;
	off(event: "error", listener: (cause: unknown) => void): unknown;
}

export async function whileOpening<T>(
	client: ConnectingClient,
	signal: AbortSignal,
	prepare: () => Promise<T>,
	destroy = () => client.destroy(),
): Promise<T> {
	const checkLateSocket = () => {
		if (signal.aborted) destroy();
	};
	const refuse = (cause: unknown) => {
		if (connectionFailure(cause) === "refused") destroy();
	};
	client.on("error", refuse);
	client.on("connect", checkLateSocket);
	signal.addEventListener("abort", destroy, { once: true });
	try {
		signal.throwIfAborted();
		await client.connect();
		signal.throwIfAborted();
		const prepared = await prepare();
		signal.throwIfAborted();
		return prepared;
	} catch (error) {
		destroy();
		throw error;
	} finally {
		client.off("connect", checkLateSocket);
		client.off("error", refuse);
		signal.removeEventListener("abort", destroy);
	}
}

export interface TerminationEmitter {
	on(
		event: "error" | "terminated",
		listener: (error: unknown) => void,
	): unknown;
	destroy(): void;
}

export function watchTermination(
	client: TerminationEmitter,
	ended: (reason: ConsumerFailureReason, cause: unknown) => void,
	revoke = () => client.destroy(),
): void {
	let terminal = false;
	const finish = (error: unknown) => {
		if (terminal) return;

		terminal = true;
		ended(connectionFailure(error), error);
	};
	client.on("terminated", finish);
	client.on("error", (error: unknown) => {
		if (connectionFailure(error) !== "refused") return;

		finish(error);
		revoke();
	});
}
