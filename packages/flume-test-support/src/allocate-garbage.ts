const CHUNK_BYTES = 1024;

/** Fills `bytes` of the heap and keeps none of it. It empties the array before it returns, since the collector reads any pointer left on the stack as a reference, and one to the full array would hold every byte. */
export function allocateGarbage(bytes: number): void {
	const chunks = Array.from({ length: bytes / CHUNK_BYTES }, (_, index) =>
		`${index}`.padEnd(CHUNK_BYTES, "x"),
	);
	chunks.length = 0;
}
