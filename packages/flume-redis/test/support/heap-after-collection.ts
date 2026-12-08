/** The bytes the heap holds once a full collection has run. */
export function heapAfterCollection(): number {
	Bun.gc(true);
	return process.memoryUsage().heapUsed;
}
