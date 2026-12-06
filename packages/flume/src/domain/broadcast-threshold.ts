const LEASES_PER_THRESHOLD = 3;

/**
 * How long a broadcast position may show no activity before it counts as
 * the position of a dead instance. A live instance shows activity at least
 * once a lease, so three leases leave room for two missed ones.
 */
export function broadcastThresholdMs(leaseMs: number): number {
	return LEASES_PER_THRESHOLD * leaseMs;
}
