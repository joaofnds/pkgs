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
