import { holdRedisRepliesAfter } from "../src/redis-reply-hold";

export function heldReads() {
	return holdRedisRepliesAfter(
		(args) => args[0] === "XREADGROUP" && args.includes("held"),
	);
}
