import { ConnectionFilter } from "./fault-proxy";
import { FrameReader } from "./frame-reader";
import { commandAt } from "./redis-command";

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
