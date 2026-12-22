import { Clock } from "@joaofnds/flume";
import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import { TimeoutError } from "@nats-io/transport-node";
import { elapsed } from "./elapsed";
import { foundNoStream } from "./publish-failure";

/** How long a request the cluster does not answer is sent again, as long as a start's default deadline. */
export const UNANSWERED_FOR_MS = 30_000;

/** How long to wait before a request no leader took is sent again. */
export const LEADERLESS_DELAY_MS = 250;

/** JetStream's "system temporarily unavailable", from a server that knows no leader for what the request names. */
const SYSTEM_TEMPORARILY_UNAVAILABLE = 10008;

/**
 * Sends a request again while the cluster has no answer to it. A cluster
 * answers none about a stream it is still creating, so the instances that
 * start together on a new topic each lose some, and refuses at once while it
 * elects a leader. Each request given here must be one that may run twice.
 */
export async function untilAnswered<T>(
	request: () => Promise<T>,
	clock: Clock,
): Promise<T> {
	const firstSentAt = clock.monotonicNow();
	for (;;) {
		try {
			return await request();
		} catch (cause) {
			const leaderless = foundNoLeader(cause);
			if (!leaderless && !(cause instanceof TimeoutError)) throw cause;
			if (clock.monotonicNow() - firstSentAt >= UNANSWERED_FOR_MS) throw cause;
			if (leaderless) await elapsed(LEADERLESS_DELAY_MS, clock);
		}
	}
}

export async function unlessMissing<T>(
	request: () => Promise<T>,
): Promise<T | undefined> {
	try {
		return await request();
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

/** Whether a request met a stream, a consumer or a cluster with no leader, which one that takes over answers. */
export function foundNoLeader(cause: unknown): boolean {
	return (
		isApiError(cause, SYSTEM_TEMPORARILY_UNAVAILABLE) || foundNoStream(cause)
	);
}

export function isApiError(cause: unknown, code: number): boolean {
	return cause instanceof JetStreamApiError && cause.code === code;
}
