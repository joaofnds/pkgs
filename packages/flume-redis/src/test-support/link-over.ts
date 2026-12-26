import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";

import { RedisLink } from "../redis-link";
import { FakeRedisClient } from "./fake-redis-client";

export function linkOver(
	connection: FakeRedisClient,
	clock: FakeClock,
): RedisLink {
	return new RedisLink({
		connection,
		name: "flume:control",
		clock,
		random: new FakeRandom(0.5),
		answerWithinMs: 30_000,
		isPermanent: () => false,
	});
}
