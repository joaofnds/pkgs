import { StartSignals } from "../application/start-plan";

export function unboundedStart(): StartSignals {
	return {
		cutoff: new AbortController().signal,
		deadline: new AbortController().signal,
	};
}
