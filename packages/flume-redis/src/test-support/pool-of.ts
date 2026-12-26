import { Clock } from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";

import { RedisDeduplicationPool } from "../redis-deduplication-pool";
import { SpyLink } from "./spy-link";

export const WAIT_LIMIT_MS = 1_000;

export function poolOf(
	links: readonly SpyLink[],
	clock: Clock = new FakeClock(),
): RedisDeduplicationPool<SpyLink> {
	return new RedisDeduplicationPool({
		links,
		clock,
		waitLimitMs: WAIT_LIMIT_MS,
	});
}
