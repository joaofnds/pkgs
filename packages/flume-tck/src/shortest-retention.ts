import { Retention } from "@joaofnds/flume";
import { MIN_RETENTION_AGE_MS } from "@joaofnds/flume/adapter/testing";

export const SHORTEST_WINDOW = Retention.window({
	maxAgeMs: MIN_RETENTION_AGE_MS,
});
