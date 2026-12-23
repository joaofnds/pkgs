export function withoutDrop(chunk: Buffer): Buffer {
	return Buffer.from(chunk.toString().replaceAll("drop", ""));
}
