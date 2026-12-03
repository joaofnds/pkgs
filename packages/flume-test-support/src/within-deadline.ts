import { setTimeout as sleep } from "node:timers/promises";

export async function withinDeadline<T>(
	action: (signal: AbortSignal) => Promise<T>,
	ms: number,
	label: string,
): Promise<T> {
	const timer = new AbortController();

	try {
		return await Promise.race([
			action(timer.signal),
			sleep(ms, undefined, { signal: timer.signal }).then(() => {
				throw new Error(`${label} exceeded its deadline`);
			}),
		]);
	} finally {
		timer.abort();
	}
}
