import { RedisConnectionState } from "../redis-connection-state";
import { RedisLink } from "../redis-link";

export async function startedWith(
	links: readonly RedisLink[],
	state: RedisConnectionState,
): Promise<void> {
	const { signal } = new AbortController();

	await Promise.all(links.map((link) => link.connect(signal)));
	state.follow();
}
