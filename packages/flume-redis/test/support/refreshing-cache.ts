import {
	DeliveryMode,
	EventHandler,
	Flume,
	Retention,
	Topic,
} from "@joaofnds/flume";
import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";
import { FakeProbe, RecordingHandler } from "@joaofnds/flume/testing";

import { redisBroker } from "../../src/index";
import { brokerUrl } from "../broker-url";

export const CACHE_TOPIC_AGE_MS = 60_000;

export function refreshingCache({
	topic,
	url = brokerUrl(),
	handler = new RecordingHandler(),
	probe = new FakeProbe(),
	slots,
}: {
	readonly topic: Topic;
	readonly url?: string;
	readonly handler?: EventHandler;
	readonly probe?: FakeProbe;
	readonly slots?: number;
}): Flume {
	const flume = new Flume({
		namespace: "billing",
		broker: redisBroker({ url }),
		probe,
	});

	flume.topic(topic.name, {
		retention: Retention.window({ maxAgeMs: CACHE_TOPIC_AGE_MS }),
	});
	flume.on({ topic: topic.name, subscription: "refresh-cache" }, handler, {
		delivery: DeliveryMode.Broadcast,
		leaseMs: MIN_LEASE_MS,
		slots,
	});

	return flume;
}
