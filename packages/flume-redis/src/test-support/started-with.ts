import { RedisConnectionState } from "../redis-connection-state";
import { RedisLink } from "../redis-link";

/** Connects the links and has the state follow them, as a broker's start does. */
export async function startedWith(
	links: readonly RedisLink[],
	state: RedisConnectionState,
): Promise<void> {
	await Promise.all(links.map((link) => link.connect()));
	state.follow();
}
