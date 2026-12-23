import { RedisConnectionState } from "../redis-connection-state";
import { RedisLink } from "../redis-link";

export async function startedWith(
	links: readonly RedisLink[],
	state: RedisConnectionState,
): Promise<void> {
	await Promise.all(links.map((link) => link.connect()));
	state.follow();
}
