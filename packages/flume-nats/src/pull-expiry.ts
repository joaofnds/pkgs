import { extensionIntervalMs } from "@joaofnds/flume";

export const MAX_PULL_EXPIRY_MS = 5_000;
/** Short enough that a delivery reaches its holder before the shortest lease's first extension is due. */
export const MIN_PULL_EXPIRY_MS = 1_000;

export function pullExpiryMs(leaseMs: number): number {
	return Math.max(
		MIN_PULL_EXPIRY_MS,
		Math.min(MAX_PULL_EXPIRY_MS, Math.floor(extensionIntervalMs(leaseMs) / 2)),
	);
}
