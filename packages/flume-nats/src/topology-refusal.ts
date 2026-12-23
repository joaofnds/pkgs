import {
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import { ConsumerListIncompleteError } from "./consumer-list-incomplete-error";
import { isApiError } from "./is-api-error";
import { wentUnanswered } from "./jetstream-answers";
import { deniedPermission } from "./publish-failure";
import { PublishUndecidedError } from "./publish-undecided-error";

const INSUFFICIENT_MEMORY = 10028;

const ACCOUNT_LIMITS_EXCEEDED = 10002;
const INSUFFICIENT_RESOURCES = 10023;
const CONSUMER_LIMIT_REACHED = 10026;
const INSUFFICIENT_STORAGE = 10047;

const AT_A_LIMIT = [
	ACCOUNT_LIMITS_EXCEEDED,
	INSUFFICIENT_RESOURCES,
	CONSUMER_LIMIT_REACHED,
	INSUFFICIENT_STORAGE,
];

interface AskedConnection {
	readonly connected: boolean;
}

export async function topologyRead<T>(
	connection: AskedConnection,
	read: () => Promise<T>,
): Promise<T> {
	if (!connection.connected) throw new TopologyReadRefusedError("disconnected");

	try {
		return await read();
	} catch (cause) {
		throw readRefusalOf(cause, connection);
	}
}

export async function topologyWrite<T>(write: () => Promise<T>): Promise<T> {
	try {
		return await write();
	} catch (cause) {
		throw writeRefusalOf(cause);
	}
}

function readRefusalOf(
	cause: unknown,
	{ connected }: AskedConnection,
): unknown {
	if (deniedPermission(cause))
		return new TopologyReadRefusedError("permission", cause);

	if (clearsByItself(cause))
		return new TopologyReadRefusedError(
			connected ? "unavailable" : "disconnected",
			cause,
		);

	return cause;
}

function writeRefusalOf(cause: unknown): unknown {
	if (deniedPermission(cause))
		return new TopologyWriteRefusedError("permission", cause);

	if (isApiError(cause, INSUFFICIENT_MEMORY))
		return new TopologyWriteRefusedError("memory", cause);

	if (clearsByItself(cause))
		return new TopologyWriteRefusedError("unavailable", cause);

	return cause;
}

function clearsByItself(cause: unknown): boolean {
	return (
		wentUnanswered(cause) ||
		cause instanceof PublishUndecidedError ||
		cause instanceof ConsumerListIncompleteError ||
		AT_A_LIMIT.some((code) => isApiError(cause, code))
	);
}
