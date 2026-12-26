import { Subscription } from "@joaofnds/flume/adapter";

import {
	groupName,
	parkingStreamKey,
	redriveStreamKey,
	topicStreamKey,
} from "../../src/redis-keys";
import { RedisClient } from "./redis-client";
import { streamGroups } from "./stream-groups";

export async function positionParts(
	client: RedisClient,
	subscription: Subscription,
): Promise<readonly string[]> {
	const stream = topicStreamKey(subscription.topic);
	const groups = await streamGroups(client, stream);
	const streams = [
		redriveStreamKey(subscription),
		parkingStreamKey(subscription),
	];
	const found = await Promise.all(streams.map((key) => client.exists(key)));

	return [
		...groups
			.filter((group) => group === groupName(subscription))
			.map((group) => `${stream} ${group}`),
		...streams.filter((_, index) => found[index] === 1),
	];
}
