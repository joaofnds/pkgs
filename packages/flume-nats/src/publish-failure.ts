import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import {
	PermissionViolationError,
	RequestError,
} from "@nats-io/transport-node";

export interface StreamLookup {
	info(stream: string): Promise<unknown>;
}

export function foundNoStream(cause: unknown): boolean {
	return (
		cause instanceof Error &&
		cause.cause instanceof RequestError &&
		cause.cause.isNoResponders()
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
