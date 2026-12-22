import { Clock } from "../ports/clock";
import { Random } from "../ports/random";
import { reconnectDelayMs } from "./reconnect-delay";
import { untilAborted } from "./until-aborted";

export interface Dialling<Connection> {
	readonly dial: () => Promise<Connection>;
	/** Whether another dial cannot fix the failure, such as a refused password. */
	readonly isPermanent: (cause: unknown) => boolean;
	/** Takes each failure another dial follows. */
	readonly failed: (cause: unknown) => void;
	readonly clock: Clock;
	readonly random: Random;
	readonly signal: AbortSignal;
}

/**
 * Dials until the server answers, waiting a longer delay after each failure.
 * Rejects with a permanent failure, and with the signal's reason once it
 * aborts and the dial in flight has settled.
 */
export async function dialUntilConnected<Connection>(
	dialling: Dialling<Connection>,
): Promise<Connection> {
	const { signal, clock, random } = dialling;
	for (let failures = 0; ; failures += 1) {
		signal.throwIfAborted();
		try {
			return await dialling.dial();
		} catch (cause) {
			signal.throwIfAborted();
			if (dialling.isPermanent(cause)) throw cause;

			dialling.failed(cause);
		}
		await waited(reconnectDelayMs(random, failures), clock, signal);
	}
}

async function waited(
	delayMs: number,
	clock: Clock,
	signal: AbortSignal,
): Promise<void> {
	const elapsed = Promise.withResolvers<void>();
	const cancel = clock.after(delayMs, elapsed.resolve);
	try {
		await untilAborted(elapsed.promise, signal);
	} finally {
		cancel();
	}
}
