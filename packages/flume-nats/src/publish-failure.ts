import { JetStreamApiCodes } from "@nats-io/jetstream";
import {
	PermissionViolationError,
	RequestError,
} from "@nats-io/transport-node";
import { isApiError } from "./is-api-error";

const STREAM_STORE_FAILED = 10077;
const DUPLICATE_MESSAGE_IN_PROCESS = 10158;

export interface StreamLookup {
	info(stream: string): Promise<unknown>;
}

export function duplicateInProcess(cause: unknown): boolean {
	return isApiError(cause, DUPLICATE_MESSAGE_IN_PROCESS);
}

export function foundNoStream(cause: unknown): boolean {
	return (
		cause instanceof Error &&
		cause.cause instanceof RequestError &&
		cause.cause.isNoResponders()
	);
}

export function reachedStreamLimit(cause: unknown): boolean {
	return isApiError(cause, STREAM_STORE_FAILED);
}

export function deniedPermission(cause: unknown): boolean {
	return (
		cause instanceof RequestError &&
		cause.cause instanceof PermissionViolationError
	);
}

export async function foundStreamGone(
	cause: unknown,
	streams: StreamLookup,
	stream: string,
): Promise<boolean> {
	return foundNoStream(cause) && (await isMissing(streams, stream));
}

async function isMissing(
	streams: StreamLookup,
	stream: string,
): Promise<boolean> {
	try {
		await streams.info(stream);
		return false;
	} catch (cause) {
		return isApiError(cause, JetStreamApiCodes.StreamNotFound);
	}
}
