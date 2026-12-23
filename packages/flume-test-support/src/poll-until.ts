import { Clock } from "@joaofnds/flume";
import { ConditionUnmetError } from "./condition-unmet-error";
import { elapsed } from "./elapsed";
import { withinDeadline } from "./within-deadline";

const POLL_INTERVAL_MS = 10;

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

		await elapsed(POLL_INTERVAL_MS, clock);
	}
}

function aborted(signal: AbortSignal): Promise<never> {
	return new Promise((_, reject) => {
		signal.addEventListener("abort", () => reject(signal.reason), {
			once: true,
		});
	});
}
