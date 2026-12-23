import { untilAborted } from "../mechanism/until-aborted";

/** Never settles until the signal aborts, and then rejects with its reason. */
export function pendingUntil(signal: AbortSignal): Promise<never> {
	return untilAborted(Promise.withResolvers<never>().promise, signal);
}
