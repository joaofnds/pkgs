import { setTimeout as delay } from "node:timers/promises";

const WITHIN_MS = 30_000;
const RETRY_AFTER_MS = 150;

export async function eventually<T>(
	observation: () => Promise<T>,
	interrupted: AbortSignal,
): Promise<T> {
	const deadline = performance.now() + WITHIN_MS;

	for (;;) {
		try {
			return await observation();
		} catch (error) {
			interrupted.throwIfAborted();

			if (performance.now() >= deadline) throw error;

			await delay(RETRY_AFTER_MS);
		}
	}
}
