import { ConnectionFilter } from "./fault-proxy";
import { Framed, FrameReader } from "./frame-reader";

const LINE_END = "\r\n";

interface Command extends Framed {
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

function commandAt(bytes: Buffer): Command | undefined {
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

/**
 * Forwards every command a Redis client sends, and from the first one that
 * `matches` forwards no reply on that connection. Redis pairs replies with
 * commands by order, so holding the replies leaves the client waiting where
 * dropping a command would hand it the next command's reply.
 */
export function holdRedisRepliesAfter(
	matches: (args: readonly string[]) => boolean,
): ConnectionFilter {
	const requests = new FrameReader(commandAt);
	let holding = false;
	return {
		request(chunk) {
			for (const { frame } of requests.read(chunk))
				holding ||= matches(frame.args);
			return chunk;
		},
		reply: (chunk) => (holding ? Buffer.alloc(0) : chunk),
	};
}

/**
 * Forwards every reply until one carries `marker` while `holding` answers
 * true, then forwards no reply on that connection from the chunk carrying it,
 * so a client that read an entry naming `marker` never receives it and waits
 * where its command left it.
 */
export function holdRedisRepliesFrom(
	marker: string,
	holding: () => boolean = () => true,
): ConnectionFilter {
	const sought = Buffer.from(marker);
	let recent = Buffer.alloc(0);
	let held = false;
	return {
		request: (chunk) => chunk,
		reply(chunk) {
			if (!held) {
				recent = Buffer.concat([recent, chunk]);
				held = recent.includes(sought) && holding();
				recent = recent.subarray(
					Math.max(0, recent.length - sought.length + 1),
				);
			}

			return held ? Buffer.alloc(0) : chunk;
		},
	};
}
