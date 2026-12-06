import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import {
	PermissionViolationError,
	RequestError,
} from "@nats-io/transport-node";

/** JetStream's "stream store failed", which a stream with discard new answers at its max_msgs and max_bytes. */
const STREAM_STORE_FAILED = 10077;

export interface StreamLookup {
	info(stream: string): Promise<unknown>;
}

/** JetStream's answer to a message id whose first message has not yet reached its stream's quorum. */
const DUPLICATE_MESSAGE_IN_PROCESS = 10158;

export function duplicateInProcess(cause: unknown): boolean {
	return (
		cause instanceof JetStreamApiError &&
		cause.code === DUPLICATE_MESSAGE_IN_PROCESS
	);
}

export function foundNoStream(cause: unknown): boolean {
	return (
		cause instanceof Error &&
		cause.cause instanceof RequestError &&
		cause.cause.isNoResponders()
	);
}

export function reachedStreamLimit(cause: unknown): boolean {
	return (
		cause instanceof JetStreamApiError && cause.code === STREAM_STORE_FAILED
	);
}

export function deniedPermission(cause: unknown): boolean {
	return (
		cause instanceof RequestError &&
		cause.cause instanceof PermissionViolationError
	);
}

export async function streamIsMissing(
	streams: StreamLookup,
	stream: string,
): Promise<boolean> {
	try {
		await streams.info(stream);
		return false;
	} catch (cause) {
		return (
			cause instanceof JetStreamApiError &&
			cause.code === JetStreamApiCodes.StreamNotFound
		);
	}
}
