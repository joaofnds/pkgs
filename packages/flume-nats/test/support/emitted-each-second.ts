import { Flume, SystemClock, Topic } from "@joaofnds/flume";
import { PUBLISH_WINDOW_MAX_COUNT } from "@joaofnds/flume/testing";
import { elapsed, outcomeOf } from "@joaofnds/flume-test-support";

const systemClock = new SystemClock();

export async function emittedEachSecond(
	flume: Flume,
	topic: Topic,
	seconds: number,
): Promise<string[]> {
	const emits: Promise<string>[] = [];

	for (let second = 0; second < seconds; second++) {
		emits.push(
			...Array.from({ length: PUBLISH_WINDOW_MAX_COUNT }, (_, order) =>
				outcomeOf(flume.emit(topic.name, { second, order })),
			),
		);
		await elapsed(1_000, systemClock);
	}

	return Promise.all(emits);
}
