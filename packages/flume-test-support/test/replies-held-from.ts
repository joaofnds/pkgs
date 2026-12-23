import { holdRedisRepliesFrom } from "../src/redis-reply-hold";

export function repliesHeldFrom(...chunks: Buffer[]): string {
	const filter = holdRedisRepliesFrom("held");
	return chunks.map((chunk) => filter.reply(chunk).toString()).join("");
}
