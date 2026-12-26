import { Clock } from "@joaofnds/flume";

import { ConditionUnmetError } from "./condition-unmet-error";

export async function withinDeadline<T>(
	condition: string,
	work: (signal: AbortSignal) => Promise<T>,
	withinMs: number,
	clock: Clock,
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
