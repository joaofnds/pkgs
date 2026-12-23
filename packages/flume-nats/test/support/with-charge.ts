import { Flume, Retention } from "@joaofnds/flume";
import { RecordingHandler } from "@joaofnds/flume/testing";

const HOUR_MS = 60 * 60 * 1000;

export function withCharge(flume: Flume, topic: string): Flume {
	flume.topic(topic, { retention: Retention.window({ maxAgeMs: HOUR_MS }) });
	flume.on({ topic, subscription: "charge" }, new RecordingHandler());

	return flume;
}
