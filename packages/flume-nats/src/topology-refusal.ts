import {
	InvalidFlumeConfigurationError,
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import { SweepRefusedError } from "@joaofnds/flume/adapter";
import { ClosedConnectionError, RequestError } from "@nats-io/transport-node";

import { ConsumerListIncompleteError } from "./consumer-list-incomplete-error";
import { PublishUndecidedError } from "./publish-undecided-error";
import {
	deniedPermission,
	keepsReplicasOutsideCluster,
	lacksMemory,
	lacksServers,
	maybeNoResponders,
	reachedConsumerLimit,
	reachedServerLimit,
	wentUnanswered,
} from "./request-failures";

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
		throw readRefusalOf(maybeNoResponders(cause) ?? cause, connection);
	}
}

export async function topologyWrite<T>(write: () => Promise<T>): Promise<T> {
	try {
		return await write();
	} catch (cause) {
		throw writeRefusalOf(maybeNoResponders(cause) ?? cause);
	}
}

export async function topicSweep(
	connection: AskedConnection,
	sweep: () => Promise<void>,
): Promise<void> {
	if (!connection.connected) {
		throw new SweepRefusedError({ reason: "unavailable" });
	}

	try {
		await sweep();
	} catch (cause) {
		throw sweepRefusalOf(maybeNoResponders(cause) ?? cause);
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

	if (lacksMemory(cause)) {
		return new TopologyWriteRefusedError("memory", cause);
	}

	if (keepsReplicasOutsideCluster(cause)) {
		return new InvalidFlumeConfigurationError({
			field: "replicas",
			requirement: "1, since the server is not part of a cluster",
		});
	}

	if (clearsByItself(cause) || lacksServers(cause) || wasCutOff(cause)) {
		return new TopologyWriteRefusedError("unavailable", cause);
	}

	return cause;
}

function sweepRefusalOf(cause: unknown): unknown {
	if (lacksMemory(cause)) {
		return new SweepRefusedError({ reason: "memory", cause });
	}

	if (clearsByItself(cause) || wasCutOff(cause)) {
		return new SweepRefusedError({ reason: "unavailable", cause });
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
		reachedConsumerLimit(cause)
	);
}
