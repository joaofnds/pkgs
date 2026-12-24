import { setInterval } from "node:timers/promises";

const DEADLINE_MS = 3000;
const POLL_MS = 10;

export async function until(condition: () => boolean | Promise<boolean>) {
	const signal = AbortSignal.timeout(DEADLINE_MS);

	for await (const _ of setInterval(POLL_MS, undefined, { signal })) {
		if (await condition()) return;
	}
}
