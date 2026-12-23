import { setImmediate } from "node:timers/promises";

export async function microtasksDrained(): Promise<void> {
	await setImmediate();
}
