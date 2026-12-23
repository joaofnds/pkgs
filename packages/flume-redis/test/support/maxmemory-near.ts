const SHARE_PAST_THE_GUARD = 0.95;

export function maxmemoryNear(usedBytes: number): number {
	return Math.ceil(usedBytes / SHARE_PAST_THE_GUARD);
}
