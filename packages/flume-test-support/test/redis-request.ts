/** The bytes a Redis client sends for one command. */
export function redisRequest(...args: string[]): Buffer {
	const bulks = args.map((arg) => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`);
	return Buffer.from(`*${args.length}\r\n${bulks.join("")}`);
}
