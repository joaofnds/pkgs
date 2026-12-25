import {
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import { ClosedConnectionError, RequestError } from "@nats-io/transport-node";
import { ConsumerListIncompleteError } from "./consumer-list-incomplete-error";
import { isApiError } from "./is-api-error";
import { wentUnanswered } from "./jetstream-answers";
import { deniedPermission, reachedServerLimit } from "./publish-failure";
import { PublishUndecidedError } from "./publish-undecided-error";

const CONSUMER_LIMIT_REACHED = 10026;
const INSUFFICIENT_MEMORY = 10028;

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
	if (deniedPermission(cause)) {
		return new TopologyReadRefusedError("permission", cause);
	}

	if (clearsByItself(cause)) {
		return new TopologyReadRefusedError(
			connected ? "unavailable" : "disconnected",
			cause,
		);
	}

	if (wasCutOff(cause)) {
		return new TopologyReadRefusedError("disconnected", cause);
	}

	return cause;
}

function writeRefusalOf(cause: unknown): unknown {
	if (deniedPermission(cause)) {
		return new TopologyWriteRefusedError("permission", cause);
	}

	if (isApiError(cause, INSUFFICIENT_MEMORY)) {
		return new TopologyWriteRefusedError("memory", cause);
	}

	if (clearsByItself(cause) || wasCutOff(cause)) {
		return new TopologyWriteRefusedError("unavailable", cause);
	}

	return cause;
}

function wasCutOff(cause: unknown): boolean {
	return (
		cause instanceof RequestError || cause instanceof ClosedConnectionError
	);
}

function clearsByItself(cause: unknown): boolean {
	return (
		wentUnanswered(cause) ||
		cause instanceof PublishUndecidedError ||
		cause instanceof ConsumerListIncompleteError ||
		reachedServerLimit(cause) ||
		isApiError(cause, CONSUMER_LIMIT_REACHED)
	);
}
