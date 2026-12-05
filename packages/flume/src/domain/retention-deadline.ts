/**
 * Whether a failed delivery's message leaves its topic before a retry could
 * finish: its remaining time under the topic's age is shorter than the next
 * retry delay plus the lease.
 */
export function meetsRetentionDeadline({
	remainingMs,
	retryDelayMs,
	leaseMs,
}: {
	readonly remainingMs: number;
	readonly retryDelayMs: number;
	readonly leaseMs: number;
}): boolean {
	return remainingMs < retryDelayMs + leaseMs;
}
