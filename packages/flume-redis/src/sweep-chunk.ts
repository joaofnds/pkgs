export const CHUNK_ENTRIES = 10_000;
/** One fewer, and a chunk whose every entry is pending would count an unknown gap as well. */
export const PENDING_LISTED = CHUNK_ENTRIES + 1;

export type TrimPrecision = "approximately" | "exactly";

export const TRIM_OPTIONS = {
	approximately: { strategyModifier: "~", LIMIT: CHUNK_ENTRIES },
	exactly: {},
} as const;
