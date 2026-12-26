import { Clock, MAX_PUBLISH_DEADLINE_MS, Random } from "@joaofnds/flume";
import { Deadline, pause } from "@joaofnds/flume/adapter";

import { jittered } from "./jittered";
import { PublishUndecidedError } from "./publish-undecided-error";
import { duplicateInProcess } from "./request-failures";

const SHORTEST_REQUEST_TIMEOUT_MS = 1;

export const PUBLISH_REQUEST_TIMEOUT_MS = MAX_PUBLISH_DEADLINE_MS;
export const IN_PROCESS_RETRY_DELAY_MS = 100;

export async function repeatedWhileInProcess<T>(
	publish: (timeoutMs: number) => Promise<T>,
	{
		clock,
		random,
		connection,
		signals,
	}: {
		readonly clock: Clock;
		readonly random: Random;
		readonly connection: { readonly connected: boolean };
		readonly signals: readonly AbortSignal[];
	},
): Promise<T> {
	const deadline = new Deadline(clock, PUBLISH_REQUEST_TIMEOUT_MS);
	for (let repeats = 0; ; repeats += 1) {
		try {
			return await publish(deadline.remainingMs);
		} catch (cause) {
			if (!duplicateInProcess(cause)) {
				throw repeats === 0 ? cause : new PublishUndecidedError(cause);
			}

			await pause(jittered(IN_PROCESS_RETRY_DELAY_MS, random), {
				clock,
				signals,
			});

			if (
				deadline.remainingMs < SHORTEST_REQUEST_TIMEOUT_MS ||
				!connection.connected ||
				signals.some(({ aborted }) => aborted)
			) {
				throw new PublishUndecidedError(cause);
			}
		}
	}
}
