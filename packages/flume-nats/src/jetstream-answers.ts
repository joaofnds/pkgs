import { Clock, pause, Random, untilAborted } from "@joaofnds/flume";
import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import { RequestError, TimeoutError } from "@nats-io/transport-node";
import { jittered } from "./jittered";
import { foundNoStream } from "./publish-failure";

/** How long a request the cluster does not answer is sent again, as long as a start's default deadline. */
export const UNANSWERED_FOR_MS = 30_000;

/** How long to wait at least before a request is sent again the first time. Short, since most often the cluster was deciding on another write and has by then. */
export const FIRST_RESEND_DELAY_MS = 10;

/** What the wait before a request is sent again grows to, for a cluster that has no leader. */
const LONGEST_RESEND_DELAY_MS = 250;

/** JetStream's "system temporarily unavailable", from a server that knows no leader for what the request names. */
const SYSTEM_TEMPORARILY_UNAVAILABLE = 10008;

/**
 * Sends a request again while the cluster has no answer to it. A cluster
 * answers none about a stream it is still creating, so the instances that
 * start together on a new topic each lose some, and refuses at once while it
 * elects a leader or has yet to decide on another write of the same subject.
 * Each request given here must be one that may run twice.
 * Rejects with the signal's reason as soon as it aborts, and sends the request
 * no more.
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
	for (let resends = 0; ; resends += 1) {
		signal?.throwIfAborted();
		try {
			return await (signal ? untilAborted(request(), signal) : request());
		} catch (cause) {
			if (!wentUnanswered(cause)) throw cause;
			if (clock.monotonicNow() - firstSentAt >= UNANSWERED_FOR_MS) throw cause;
		}
		await pause(jittered(resendDelayMs(resends), random), {
			clock,
			signals: signal ? [signal] : [],
		});
	}
}

function resendDelayMs(resends: number): number {
	return Math.min(
		LONGEST_RESEND_DELAY_MS,
		FIRST_RESEND_DELAY_MS * 2 ** resends,
	);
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

/** Whether a write that expected a last sequence lost to another writer's, which a read now finds. */
export function isLostWrite(cause: unknown): boolean {
	return isApiError(cause, JetStreamApiCodes.StreamWrongLastSequence);
}

/** Whether a write that expected a last sequence met another writer's, stored or still on its way to its stream's quorum. */
export function meetsAnotherWrite(cause: unknown): boolean {
	return isLostWrite(cause) || foundUndecidedWrite(cause);
}

/** Whether the server never took a request, so the same one may succeed when it is sent again. */
export function wentUnanswered(cause: unknown): boolean {
	return (
		cause instanceof TimeoutError ||
		foundNoLeader(cause) ||
		foundUndecidedWrite(cause)
	);
}

function foundUndecidedWrite(cause: unknown): boolean {
	return isApiError(cause, JetStreamApiCodes.StreamWrongLastSequenceUnknown);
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
