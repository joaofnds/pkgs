const MISSED_LEASES_ALLOWED = 2;

export function broadcastThresholdMs(leaseMs: number): number {
	return (MISSED_LEASES_ALLOWED + 1) * leaseMs;
}
