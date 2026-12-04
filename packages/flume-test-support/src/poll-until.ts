import { Clock, SystemClock } from "@joaofnds/flume";
import { ConditionUnmetError } from "./condition-unmet-error";

const POLL_INTERVAL_MS = 10;

export async function pollUntil(
	condition: string,
	met: () => boolean | Promise<boolean>,
	withinMs: number,
	clock: Clock = new SystemClock(),
): Promise<void> {
	const deadline = clock.monotonicNow() + withinMs;
	while (!(await met())) {
		if (clock.monotonicNow() >= deadline)
			throw new ConditionUnmetError({ condition, withinMs });
		await new Promise<void>((resolve) =>
			clock.after(POLL_INTERVAL_MS, resolve),
		);
	}
}
