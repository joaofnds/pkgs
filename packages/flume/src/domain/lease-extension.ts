const EXTENSIONS_PER_LEASE = 3;

/**
 * How often the holder of a delivery extends its lease. An adapter that
 * fences a holder or bounds a pull against the next extension derives its
 * threshold from this.
 */
export function extensionIntervalMs(leaseMs: number): number {
	return Math.floor(leaseMs / EXTENSIONS_PER_LEASE);
}
