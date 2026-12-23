import { Deadline } from "../mechanism/deadline";
import { pause } from "../mechanism/pause";
import { Clock } from "../ports/clock";
import { DeliveredMessage } from "../ports/consumer";
import { Random } from "../ports/random";

const RETRY_DELAY_MS = 250;

export interface AcknowledgementTerms {
	readonly leaseMs: number;
	readonly clock: Clock;
	readonly random: Random;
	readonly signals: readonly AbortSignal[];
}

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
	const leaseEnd = new Deadline(clock, leaseMs);
	let failure: unknown;

	do {
		try {
			return await msg.ack();
		} catch (cause) {
			failure = cause;
		}

		const delayMs = RETRY_DELAY_MS * (1 + random.fraction());

		await pause(delayMs, { clock, signals });
	} while (!signals.some(({ aborted }) => aborted) && !leaseEnd.passed);

	throw failure;
}
