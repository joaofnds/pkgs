import { Clock, pause, Random, untilAborted } from "@joaofnds/flume";
import { JetStreamApiCodes } from "@nats-io/jetstream";
import { RequestError, TimeoutError } from "@nats-io/transport-node";
import { isApiError } from "./is-api-error";
import { jittered } from "./jittered";
import { foundNoStream } from "./publish-failure";

export const UNANSWERED_FOR_MS = 30_000;

export const FIRST_RESEND_DELAY_MS = 10;

const LONGEST_RESEND_DELAY_MS = 250;

const SYSTEM_TEMPORARILY_UNAVAILABLE = 10008;

/** A request that went unanswered may still have run, so each one given here must be safe to run twice. */
export async function untilAnswered<T>(
	request: () => Promise<T>,
	{
		clock,
		random,
		signal,
	}: {
		readonly clock: Clock;
		readonly random: Random;
		readonly signal: AbortSignal;
	},
): Promise<T> {
	const firstSentAt = clock.monotonicNow();

	for (let resends = 0; ; resends += 1) {
		signal.throwIfAborted();

		try {
			return await untilAborted(request(), signal);
		} catch (cause) {
			if (!wentUnanswered(cause)) throw cause;

			if (clock.monotonicNow() - firstSentAt >= UNANSWERED_FOR_MS) throw cause;
		}

		await pause(jittered(resendDelayMs(resends), random), {
			clock,
			signals: [signal],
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

export function isLostWrite(cause: unknown): boolean {
	return isApiError(cause, JetStreamApiCodes.StreamWrongLastSequence);
}

export function meetsAnotherWrite(cause: unknown): boolean {
	return isLostWrite(cause) || foundUndecidedWrite(cause);
}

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

export function foundNoLeader(cause: unknown): boolean {
	return (
		isApiError(cause, SYSTEM_TEMPORARILY_UNAVAILABLE) ||
		foundNoStream(cause) ||
		(cause instanceof RequestError && cause.isNoResponders())
	);
}
