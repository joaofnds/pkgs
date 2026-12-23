import { Clock, pause, Random } from "@joaofnds/flume";
import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import { RequestError, TimeoutError } from "@nats-io/transport-node";
import { jittered } from "./jittered";
import { foundNoStream } from "./publish-failure";

/** How long a request the cluster does not answer is sent again, as long as a start's default deadline. */
export const UNANSWERED_FOR_MS = 30_000;

/** The shortest wait before a request the cluster did not answer is sent again. */
export const RESEND_DELAY_MS = 250;

/** JetStream's "system temporarily unavailable", from a server that knows no leader for what the request names. */
const SYSTEM_TEMPORARILY_UNAVAILABLE = 10008;

/**
 * Sends a request again while the cluster has no answer to it. A cluster
 * answers none about a stream it is still creating, so the instances that
 * start together on a new topic each lose some, and refuses at once while it
 * elects a leader. Each request given here must be one that may run twice.
 * Rejects with the signal's reason once it aborts, sending the request no more.
 */
export async function untilAnswered<T>(
	request: () => Promise<T>,
	{
		clock,
		random,
		signal,
	}: {
		readonly clock: Clock;
		readonly random: Random;
		readonly signal?: AbortSignal;
	},
): Promise<T> {
	const firstSentAt = clock.monotonicNow();
	for (;;) {
		signal?.throwIfAborted();
		try {
			return await request();
		} catch (cause) {
			if (!wentUnanswered(cause)) throw cause;
			if (clock.monotonicNow() - firstSentAt >= UNANSWERED_FOR_MS) throw cause;
		}
		await pause(jittered(RESEND_DELAY_MS, random), {
			clock,
			signals: signal ? [signal] : [],
		});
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

/** Whether the server never took a request, so the same one may succeed when it is sent again. */
export function wentUnanswered(cause: unknown): boolean {
	return cause instanceof TimeoutError || foundNoLeader(cause);
}

/** Whether a request met a stream, a consumer or a cluster with no leader, which one that takes over answers. */
export function foundNoLeader(cause: unknown): boolean {
	return (
		isApiError(cause, SYSTEM_TEMPORARILY_UNAVAILABLE) ||
		foundNoStream(cause) ||
		(cause instanceof RequestError && cause.isNoResponders())
	);
}

export function isApiError(cause: unknown, code: number): boolean {
	return cause instanceof JetStreamApiError && cause.code === code;
}
