const SECOND_MS = 1_000;
export const MIN_DEDUPLICATION_WINDOW_MS = SECOND_MS;
export const MAX_DEDUPLICATION_WINDOW_MS = 24 * 60 * 60 * SECOND_MS;
export const DEFAULT_DEDUPLICATION_WINDOW_MS = 2 * 60 * SECOND_MS;

/** The window of a topic that declares none, which can be no longer than the topic's age. */
export function defaultDeduplicationWindow(maxAgeMs: number): number {
	return Math.min(DEFAULT_DEDUPLICATION_WINDOW_MS, maxAgeMs);
}

export function isDeduplicationWindow(
	value: unknown,
	maxAgeMs: number,
): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= MIN_DEDUPLICATION_WINDOW_MS &&
		value <= MAX_DEDUPLICATION_WINDOW_MS &&
		value <= maxAgeMs
	);
}
