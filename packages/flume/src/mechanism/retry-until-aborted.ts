import { Clock } from "../ports/clock";
import { Random } from "../ports/random";
import { pause } from "./pause";
import { reconnectDelayMs } from "./reconnect-delay";

export interface Retrying<T> {
	readonly attempt: () => Promise<T>;
	readonly isPermanent: (cause: unknown) => boolean;
	readonly failed: (cause: unknown) => void;
	readonly clock: Clock;
	readonly random: Random;
	readonly signal: AbortSignal;
}

/** Once the signal aborts it resolves with what an attempt in flight still produces, such as a connection the caller has to close, and otherwise rejects with the signal's reason. */
export async function retryUntilAborted<T>({
	attempt,
	isPermanent,
	failed,
	clock,
	random,
	signal,
}: Retrying<T>): Promise<T> {
	for (let failures = 0; ; failures += 1) {
		signal.throwIfAborted();

		try {
			return await attempt();
		} catch (cause) {
			signal.throwIfAborted();

			if (isPermanent(cause)) throw cause;

			failed(cause);
		}

		await pause(reconnectDelayMs(random, failures), {
			clock,
			signals: [signal],
		});
	}
}
