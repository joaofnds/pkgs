import { RedisClient } from "./redis-client";

export async function answeredPings(
	client: RedisClient,
	count: number,
): Promise<void> {
	for (let answered = 0; answered < count; answered += 1) {
		await Promise.allSettled([client.ping()]);
	}
}
