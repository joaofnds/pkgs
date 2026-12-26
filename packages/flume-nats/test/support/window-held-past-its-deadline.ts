import { Flume, Topic } from "@joaofnds/flume";
import { FaultProxy, outcomeOf } from "@joaofnds/flume-test-support";
import { PUBLISH_WINDOW_MAX_COUNT } from "@joaofnds/flume/adapter/testing";

import { topicSubject } from "../../src/nats-names";

export async function windowHeldPastItsDeadline(
	proxy: FaultProxy,
	flume: Flume,
	topic: string,
): Promise<unknown[]> {
	const stalled = proxy.stallOn(topicSubject(new Topic(topic)));
	const emits = Array.from({ length: PUBLISH_WINDOW_MAX_COUNT }, (_, order) =>
		outcomeOf(flume.emit(topic, order)),
	);

	await stalled;

	return Promise.all(emits);
}
