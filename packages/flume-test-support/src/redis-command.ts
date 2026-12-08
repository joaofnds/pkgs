import { Framed } from "./frame-reader";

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

/** Reads the command at the start of `bytes`, or nothing while it is incomplete. */
export function commandAt(bytes: Buffer): RedisCommand | undefined {
	const header = lineAt(bytes, 0);
	if (!header) return undefined;

	const args: string[] = [];
	let offset = header.next;
	for (
		let remaining = Number(header.text.slice(1));
		remaining > 0;
		remaining--
	) {
		const size = lineAt(bytes, offset);
		if (!size) return undefined;
		const end = size.next + Number(size.text.slice(1));
		if (bytes.length < end + LINE_END.length) return undefined;
		args.push(bytes.subarray(size.next, end).toString());
		offset = end + LINE_END.length;
	}
	return { length: offset, args };
}
