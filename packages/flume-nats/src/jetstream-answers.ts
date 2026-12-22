import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import { TimeoutError } from "@nats-io/transport-node";

/** The most times one unanswered request is sent. At the driver's 5 s timeout they take as long as a start's default deadline. */
export const MAX_UNANSWERED_REQUESTS = 6;

/**
 * Sends a request again while the server leaves it unanswered. A cluster
 * answers none about a stream it is still creating, so the instances that
 * start together on a new topic each lose some. Each request given here must
 * be one that may run twice.
 */
export async function untilAnswered<T>(request: () => Promise<T>): Promise<T> {
	for (let sent = 1; ; sent += 1) {
		try {
			return await request();
		} catch (cause) {
			if (!(cause instanceof TimeoutError)) throw cause;
			if (sent === MAX_UNANSWERED_REQUESTS) throw cause;
		}
	}
}

export async function unlessMissing<T>(
	request: () => Promise<T>,
): Promise<T | undefined> {
	try {
		return await untilAnswered(request);
	} catch (cause) {
		if (isMissing(cause)) return undefined;
		throw cause;
	}
}

export function isMissing(cause: unknown): boolean {
	return (
		isApiError(cause, JetStreamApiCodes.StreamNotFound) ||
		isApiError(cause, JetStreamApiCodes.ConsumerNotFound)
	);
}

/** Whether a write that expected a last sequence lost to another writer. A replicated stream answers with a code of its own. */
export function isLostWrite(cause: unknown): boolean {
	return (
		isApiError(cause, JetStreamApiCodes.StreamWrongLastSequence) ||
		isApiError(cause, JetStreamApiCodes.StreamWrongLastSequenceUnknown)
	);
}

export function isApiError(cause: unknown, code: number): boolean {
	return cause instanceof JetStreamApiError && cause.code === code;
}
