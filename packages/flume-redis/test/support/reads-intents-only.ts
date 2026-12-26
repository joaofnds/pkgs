import { Topic } from "@joaofnds/flume";

import {
	gapsKey,
	retainedStartsKey,
	subscriptionIndexKey,
	sweepIntentKey,
	sweepLockKey,
	topicStreamKey,
} from "../../src/redis-keys";

const WRITABLE = [
	topicStreamKey,
	subscriptionIndexKey,
	retainedStartsKey,
	gapsKey,
	sweepLockKey,
];

export function readsIntentsOnly(topic: Topic): readonly string[] {
	return [
		"&*",
		"+@all",
		`%R~${sweepIntentKey(topic)}`,
		...WRITABLE.map((key) => `~${key(topic)}`),
	];
}
