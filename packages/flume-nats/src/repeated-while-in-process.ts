import { Clock, MAX_PUBLISH_DEADLINE_MS, pause, Random } from "@joaofnds/flume";
import { jittered } from "./jittered";
import { duplicateInProcess } from "./publish-failure";
import { PublishUndecidedError } from "./publish-undecided-error";

/** How long a publish and its repeats may take in all. No shorter than the longest publish deadline, so the dispatcher's deadline, not the client's, decides when an emit is unknown. */
export const PUBLISH_REQUEST_TIMEOUT_MS = MAX_PUBLISH_DEADLINE_MS;

/** The client refuses to send a request with less time than this. */
const SHORTEST_REQUEST_TIMEOUT_MS = 1;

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
	const startedAt = clock.monotonicNow();
	let timeoutMs = PUBLISH_REQUEST_TIMEOUT_MS;

	for (let repeats = 0; ; repeats += 1) {
		try {
			return await publish(timeoutMs);
		} catch (cause) {
			if (!duplicateInProcess(cause))
				throw repeats === 0 ? cause : new PublishUndecidedError(cause);

			await pause(jittered(IN_PROCESS_RETRY_DELAY_MS, random), {
				clock,
				signals,
			});

			timeoutMs =
				PUBLISH_REQUEST_TIMEOUT_MS - (clock.monotonicNow() - startedAt);

			if (
				timeoutMs < SHORTEST_REQUEST_TIMEOUT_MS ||
				!connection.connected ||
				signals.some(({ aborted }) => aborted)
			)
				throw new PublishUndecidedError(cause);
		}
	}
}
