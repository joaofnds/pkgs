import { Framed } from "./frame-reader";
import { MalformedFrameError } from "./malformed-frame-error";

const LINE_END = "\r\n";

/** One command a Redis client sent, read from its RESP array of bulk strings. */
export interface RedisCommand extends Framed {
	readonly args: readonly string[];
}

function lineAt(
	bytes: Buffer,
	offset: number,
): { text: string; next: number } | undefined {
	const end = bytes.indexOf(LINE_END, offset);
	if (end < 0) return undefined;
	return {
		text: bytes.subarray(offset, end).toString(),
		next: end + LINE_END.length,
	};
}

function sizeIn(line: string): number {
	if (!/^\d+$/.test(line.slice(1))) throw new MalformedFrameError(line);
	return Number(line.slice(1));
}

/** Reads the command at the start of `bytes`, or nothing while it is incomplete. */
export function commandAt(bytes: Buffer): RedisCommand | undefined {
	const header = lineAt(bytes, 0);
	if (!header) return undefined;

	const args: string[] = [];
	let offset = header.next;
	for (let remaining = sizeIn(header.text); remaining > 0; remaining--) {
		const size = lineAt(bytes, offset);
		if (!size) return undefined;
		const end = size.next + sizeIn(size.text);
		if (bytes.length < end + LINE_END.length) return undefined;
		args.push(bytes.subarray(size.next, end).toString());
		offset = end + LINE_END.length;
	}
	return { length: offset, args };
}
