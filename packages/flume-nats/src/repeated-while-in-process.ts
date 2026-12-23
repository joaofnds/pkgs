import { Clock, MAX_PUBLISH_DEADLINE_MS, Random } from "@joaofnds/flume";
import { elapsed } from "./elapsed";
import { jittered } from "./jittered";
import { duplicateInProcess } from "./publish-failure";

/** How long a publish and its repeats may take in all. No shorter than the longest publish deadline, so the dispatcher's deadline, not the client's, decides when an emit is unknown. */
export const PUBLISH_REQUEST_TIMEOUT_MS = MAX_PUBLISH_DEADLINE_MS;

/** The shortest wait before a publish the server answered as a duplicate still in process is repeated. */
export const IN_PROCESS_RETRY_DELAY_MS = 100;

/**
 * Publishes under a message id, and again while the server answers that the
 * first message of that id is still on its way to its stream's quorum. Each
 * publish is given the time that is left for it.
 */
export async function repeatedWhileInProcess<T>(
	publish: (timeoutMs: number) => Promise<T>,
	{ clock, random }: { readonly clock: Clock; readonly random: Random },
): Promise<T> {
	const startedAt = clock.monotonicNow();
	let timeoutMs = PUBLISH_REQUEST_TIMEOUT_MS;
	for (;;) {
		try {
			return await publish(timeoutMs);
		} catch (cause) {
			if (!duplicateInProcess(cause)) throw cause;

			await elapsed(jittered(IN_PROCESS_RETRY_DELAY_MS, random), clock);
			timeoutMs =
				PUBLISH_REQUEST_TIMEOUT_MS - (clock.monotonicNow() - startedAt);
			if (timeoutMs <= 0) throw cause;
		}
	}
}
