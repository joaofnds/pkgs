const CHUNK_BYTES = 1024;

/** Fills `bytes` of the heap and keeps none of it. The collector scans the stack, so a caller that filled it in its own frame could still hold it. */
export function allocateGarbage(bytes: number): void {
	Array.from({ length: bytes / CHUNK_BYTES }, (_, index) =>
		`${index}`.padEnd(CHUNK_BYTES, "x"),
	);
}
