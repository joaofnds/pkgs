import { RedisConnectionState } from "../redis-connection-state";
import { RedisLink } from "../redis-link";

export async function startedWith(
	links: readonly RedisLink[],
	state: RedisConnectionState,
): Promise<void> {
	const abort = new AbortController();

	await Promise.all(links.map((link) => link.connect(abort.signal)));
	state.follow();
}
