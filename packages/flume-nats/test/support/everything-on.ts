import { SystemClock, Topic } from "@joaofnds/flume";
import { TopicSweep } from "@joaofnds/flume/adapter";

import { topicSweep } from "./topic-sweep";

const systemClock = new SystemClock();

const HOUR_MS = 60 * 60 * 1000;

export function everythingOn(topic: Topic): TopicSweep {
	return topicSweep(topic, systemClock.now().getTime() + HOUR_MS);
}
