const LINE_END = Buffer.from("\r\n");

export function respArray(strings: readonly Buffer[]): Buffer {
	return Buffer.concat([
		Buffer.from(`*${strings.length}\r\n`),
		...strings.flatMap((string) => [
			Buffer.from(`$${string.length}\r\n`),
			string,
			LINE_END,
		]),
	]);
}
