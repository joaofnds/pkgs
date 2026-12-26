import { Clock, Random } from "@joaofnds/flume";
import { Deadline, pause, untilAborted } from "@joaofnds/flume/adapter";

import { jittered } from "./jittered";
import { isMissing, wentUnanswered } from "./request-failures";

export const UNANSWERED_FOR_MS = 30_000;

const MISSING_FOR_MS = 5_000;

export const FIRST_RESEND_DELAY_MS = 10;

const LONGEST_RESEND_DELAY_MS = 250;

interface Asking {
	readonly clock: Clock;
	readonly random: Random;
	readonly signal: AbortSignal;
}

interface Repeats {
	readonly after: (cause: unknown) => boolean;
	readonly forMs: number;
}

/** A request that went unanswered may still have run, so each one given here must be safe to run twice. */
export function untilAnswered<T>(
	request: () => Promise<T>,
	asking: Asking,
): Promise<T> {
	return askedAgain(request, asking, {
		after: wentUnanswered,
		forMs: UNANSWERED_FOR_MS,
	});
}

/** A leader that returns to its cluster reports missing what was created without it, until it hears from the new leader. */
export function untilFound<T>(
	request: () => Promise<T>,
	asking: Asking,
): Promise<T> {
	return askedAgain(request, asking, {
		after: isMissing,
		forMs: MISSING_FOR_MS,
	});
}

async function askedAgain<T>(
	request: () => Promise<T>,
	{ clock, random, signal }: Asking,
	{ after, forMs }: Repeats,
): Promise<T> {
	const deadline = new Deadline(clock, forMs);
	for (let resends = 0; ; resends += 1) {
		signal.throwIfAborted();

		try {
			return await untilAborted(request(), signal);
		} catch (cause) {
			if (!after(cause) || deadline.passed) throw cause;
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

export async function maybeMissing<T>(
	request: () => Promise<T>,
): Promise<T | undefined> {
	try {
		return await request();
	} catch (cause) {
		if (isMissing(cause)) return undefined;

		throw cause;
	}
}
