import { InfoReply } from "../../src/info-reply";
import { RedisClient } from "./redis-client";

export async function usedMemory(client: RedisClient): Promise<number> {
	const reported = new InfoReply(await client.info("memory")).maybeField(
		"used_memory",
	);
	if (reported === undefined) {
		throw new Error("the server reports no used_memory");
	}

	return Number(reported);
}
