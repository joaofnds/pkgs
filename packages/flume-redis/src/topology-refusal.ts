import {
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import { SweepRefusedError } from "@joaofnds/flume/adapter";
import { ErrorReply } from "redis";

import { clearsByItself, isErrorCode } from "./reply-codes";

interface AskedConnection {
	readonly isReady: boolean;
}

export async function topologyRead<T>(
	connection: AskedConnection,
	read: () => Promise<T>,
): Promise<T> {
	try {
		return await read();
	} catch (cause) {
		throw readRefusalOf(cause, connection);
	}
}

export async function topologyWrite<T>(
	connection: AskedConnection,
	write: () => Promise<T>,
): Promise<T> {
	try {
		return await write();
	} catch (cause) {
		throw writeRefusalOf(cause, connection);
	}
}

export async function topicSweep<T>(
	connections: readonly AskedConnection[],
	sweep: () => Promise<T>,
): Promise<T> {
	try {
		return await sweep();
	} catch (cause) {
		throw sweepRefusalOf(cause, connections);
	}
}

function readRefusalOf(cause: unknown, connection: AskedConnection): unknown {
	if (cause instanceof TopologyWriteRefusedError) return cause;

	if (isErrorCode(cause, "NOPERM")) {
		return new TopologyReadRefusedError("permission", cause);
	}

	if (clearsByItself(cause)) {
		return new TopologyReadRefusedError("unavailable", cause);
	}

	if (leftUnanswered(cause, connection)) {
		return new TopologyReadRefusedError("disconnected", cause);
	}

	return cause;
}

function writeRefusalOf(cause: unknown, connection: AskedConnection): unknown {
	if (isErrorCode(cause, "NOPERM")) {
		return new TopologyWriteRefusedError("permission", cause);
	}

	if (isErrorCode(cause, "OOM")) {
		return new TopologyWriteRefusedError("memory", cause);
	}

	if (clearsByItself(cause) || leftUnanswered(cause, connection)) {
		return new TopologyWriteRefusedError("unavailable", cause);
	}

	return cause;
}

function sweepRefusalOf(
	cause: unknown,
	connections: readonly AskedConnection[],
): unknown {
	if (cause instanceof SweepRefusedError) return cause;

	if (isErrorCode(cause, "OOM")) {
		return new SweepRefusedError({ reason: "memory", cause });
	}

	if (
		clearsByItself(cause) ||
		connections.some((connection) => leftUnanswered(cause, connection))
	) {
		return new SweepRefusedError({ reason: "unavailable", cause });
	}

	return cause;
}

function leftUnanswered(cause: unknown, { isReady }: AskedConnection): boolean {
	return !isReady && !(cause instanceof ErrorReply);
}
