import { untilAborted } from "../mechanism/until-aborted";

export function pendingUntil(signal: AbortSignal): Promise<never> {
	return untilAborted(Promise.withResolvers<never>().promise, signal);
}
