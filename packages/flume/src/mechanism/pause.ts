import { Clock } from "../ports/clock";

/** Resolves once `ms` have passed on the clock, or as soon as one of `signals` aborts. */
export function pause(
	ms: number,
	{
		clock,
		signals,
	}: { readonly clock: Clock; readonly signals: readonly AbortSignal[] },
): Promise<void> {
	return new Promise((resolve) => {
		const wake = () => {
			cancel();
			for (const signal of signals) signal.removeEventListener("abort", wake);
			resolve();
		};
		const cancel = clock.after(ms, wake);
		for (const signal of signals)
			signal.addEventListener("abort", wake, { once: true });
		if (signals.some(({ aborted }) => aborted)) wake();
	});
}
