import { pause } from "../mechanism/pause";
import { Clock } from "../ports/clock";
import { DeliveredMessage } from "../ports/consumer";
import { Random } from "../ports/random";

/** The shortest wait before an acknowledgement nobody confirmed is sent again, and the most that chance adds to it. */
const RETRY_DELAY_MS = 250;

export interface AcknowledgementTerms {
	readonly leaseMs: number;
	readonly clock: Clock;
	readonly random: Random;
	/** One of them aborts once the instance may settle nothing more. */
	readonly signals: readonly AbortSignal[];
}

/**
 * Sends the acknowledgement of `lastCopy` until the broker confirms it, since
 * one lost with its connection runs the event again. It rejects with the last
 * failure a lease after the first try, when the broker gives the event out
 * again, unless that copy has arrived meanwhile to be acknowledged instead.
 */
export async function acknowledge(
	lastCopy: () => DeliveredMessage,
	terms: AcknowledgementTerms,
): Promise<void> {
	const copy = lastCopy();
	try {
		await acknowledgeWithinLease(copy, terms);
	} catch (cause) {
		if (lastCopy() === copy) throw cause;

		await acknowledge(lastCopy, terms);
	}
}

async function acknowledgeWithinLease(
	msg: DeliveredMessage,
	{ leaseMs, clock, random, signals }: AcknowledgementTerms,
): Promise<void> {
	const lastTryBeforeMs = clock.monotonicNow() + leaseMs;
	let failure: unknown;
	do {
		try {
			return await msg.ack();
		} catch (cause) {
			failure = cause;
		}

		const delayMs = Math.ceil(RETRY_DELAY_MS * (1 + random.fraction()));
		await pause(delayMs, { clock, signals });
	} while (
		!signals.some(({ aborted }) => aborted) &&
		clock.monotonicNow() < lastTryBeforeMs
	);

	throw failure;
}
