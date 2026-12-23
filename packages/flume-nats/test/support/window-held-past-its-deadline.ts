import { Flume, Topic } from "@joaofnds/flume";
import { PUBLISH_WINDOW_MAX_COUNT } from "@joaofnds/flume/testing";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { topicSubject } from "../../src/nats-names";
import { emitOutcome } from "./emit-outcome";

export async function windowHeldPastItsDeadline(
	proxy: FaultProxy,
	flume: Flume,
	topic: string,
): Promise<unknown[]> {
	const stalled = proxy.stallOn(topicSubject(new Topic(topic)));
	const emits = Array.from({ length: PUBLISH_WINDOW_MAX_COUNT }, (_, order) =>
		emitOutcome(flume.emit(topic, order)),
	);

	await stalled;

	return Promise.all(emits);
}
