import { Clock, SystemClock } from "@joaofnds/flume";
import { ConditionUnmetError } from "./condition-unmet-error";

/** Runs `work` with a signal that aborts with `ConditionUnmetError` once `withinMs` passes, and settles as the work does, so the work ends itself on that abort and reports in its own words what it left unfinished. */
export async function withinDeadline<T>(
	condition: string,
	work: (signal: AbortSignal) => Promise<T>,
	withinMs: number,
	clock: Clock = new SystemClock(),
): Promise<T> {
	const deadline = new AbortController();
	const cancel = clock.after(withinMs, () =>
		deadline.abort(new ConditionUnmetError({ condition, withinMs })),
	);

	try {
		return await work(deadline.signal);
	} finally {
		cancel();
	}
}
