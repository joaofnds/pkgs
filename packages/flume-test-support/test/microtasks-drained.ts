import { setImmediate } from "node:timers/promises";

/** Resolves once no microtask is left to run, so what waits then waits on the clock or on input. */
export async function microtasksDrained(): Promise<void> {
	await setImmediate();
}
