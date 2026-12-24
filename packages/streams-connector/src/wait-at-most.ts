import type { Timers } from "./timers";

export async function waitAtMost(
	ms: number,
	work: Promise<unknown>,
	timers: Timers,
) {
	const settled = new AbortController();
	const deadline = timers.pause(ms, settled.signal);

	await Promise.race([work, deadline]).finally(() => settled.abort());
}
