import { Clock } from "@joaofnds/flume";
import { ConditionUnmetError } from "./condition-unmet-error";
import { withinDeadline } from "./within-deadline";

const POLL_INTERVAL_MS = 10;

/** Checks `met` every 10 ms until it holds, `withinMs` has passed, or one check has gone unanswered for `withinMs`. */
export async function pollUntil(
	condition: string,
	met: () => boolean | Promise<boolean>,
	withinMs: number,
	clock: Clock,
): Promise<void> {
	const deadline = clock.monotonicNow() + withinMs;
	const check = () =>
		withinDeadline(
			condition,
			(signal) => Promise.race([met(), aborted(signal)]),
			withinMs,
			clock,
		);

	while (!(await check())) {
		if (clock.monotonicNow() >= deadline)
			throw new ConditionUnmetError({ condition, withinMs });

		await new Promise<void>((resolve) =>
			clock.after(POLL_INTERVAL_MS, resolve),
		);
	}
}

function aborted(signal: AbortSignal): Promise<never> {
	return new Promise((_, reject) => {
		signal.addEventListener("abort", () => reject(signal.reason), {
			once: true,
		});
	});
}
