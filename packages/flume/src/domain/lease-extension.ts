const EXTENSIONS_PER_LEASE = 3;

export function extensionIntervalMs(leaseMs: number): number {
	return Math.floor(leaseMs / EXTENSIONS_PER_LEASE);
}
