import { Flume, Topic } from "@joaofnds/flume";
import { PUBLISH_WINDOW_MAX_COUNT } from "@joaofnds/flume/adapter/testing";
import { FakeClock } from "@joaofnds/flume/testing";

import { outcomeOf } from "./emit-outcomes";

export async function emitEachSecond({
	flume,
	topic,
	clock,
	seconds,
}: {
	readonly flume: Flume;
	readonly topic: Topic;
	readonly clock: FakeClock;
	readonly seconds: number;
}): Promise<string[]> {
	const outcomes: string[] = [];

	for (let second = 0; second < seconds; second++) {
		const window = Array.from(
			{ length: PUBLISH_WINDOW_MAX_COUNT },
			(_, order) => outcomeOf(flume.emit(topic.name, { second, order })),
		);

		const settled = await Promise.all(window);
		outcomes.push(...settled);
		clock.advance(1_000);
	}

	return outcomes;
}
