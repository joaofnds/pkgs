import { isIntegerWithin } from "./is-integer-within";

const SECOND_MS = 1_000;
export const MIN_DEDUPLICATION_WINDOW_MS = SECOND_MS;
export const MAX_DEDUPLICATION_WINDOW_MS = 24 * 60 * 60 * SECOND_MS;
export const DEFAULT_DEDUPLICATION_WINDOW_MS = 2 * 60 * SECOND_MS;

export function defaultDeduplicationWindow(maxAgeMs: number): number {
	return Math.min(DEFAULT_DEDUPLICATION_WINDOW_MS, maxAgeMs);
}

export function isDeduplicationWindow(
	value: unknown,
	{ maxAgeMs }: { readonly maxAgeMs: number },
): value is number {
	return isIntegerWithin(
		value,
		MIN_DEDUPLICATION_WINDOW_MS,
		Math.min(MAX_DEDUPLICATION_WINDOW_MS, maxAgeMs),
	);
}
