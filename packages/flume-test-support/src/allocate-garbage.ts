const CHUNK_BYTES = 1024;

/** Without the emptied array, a pointer left on the stack keeps every byte from the collector. */
export function allocateGarbage(bytes: number): void {
	const chunks = Array.from({ length: bytes / CHUNK_BYTES }, (_, index) =>
		`${index}`.padEnd(CHUNK_BYTES, "x"),
	);
	chunks.length = 0;
}
