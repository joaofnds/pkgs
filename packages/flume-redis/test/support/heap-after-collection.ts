export function heapAfterCollection(): number {
	Bun.gc(true);
	return process.memoryUsage().heapUsed;
}
