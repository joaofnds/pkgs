const LEASES_PER_THRESHOLD = 3;

/** A live instance shows activity at least once a lease, so three leases leave room for two missed ones. */
export function broadcastThresholdMs(leaseMs: number): number {
	return LEASES_PER_THRESHOLD * leaseMs;
}
