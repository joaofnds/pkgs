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
 * one lost with its connection runs the event again. A lease after the first
 * try the broker gives the event out again, and a copy that has arrived by then
 * is acknowledged instead, for one lease more. It rejects with the last failure
 * once that has passed, since a broker that refuses every acknowledgement
 * otherwise holds the slot for good.
 */
export async function acknowledge(
	lastCopy: () => DeliveredMessage,
	terms: AcknowledgementTerms,
): Promise<void> {
	const copy = lastCopy();
	try {
		await acknowledgeWithinLease(copy, terms);
	} catch (cause) {
		const redelivered = lastCopy();
		if (redelivered === copy) throw cause;

		await acknowledgeWithinLease(redelivered, terms);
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
