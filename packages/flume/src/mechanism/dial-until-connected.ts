import { Clock } from "../ports/clock";
import { Random } from "../ports/random";
import { pause } from "./pause";
import { reconnectDelayMs } from "./reconnect-delay";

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
 * Rejects with a permanent failure. Once the signal aborts it dials no more: it
 * resolves with the connection a dial in flight still opens, for the caller to
 * close, and otherwise rejects with the signal's reason.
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
		await pause(reconnectDelayMs(random, failures), {
			clock,
			signals: [signal],
		});
	}
}
