import {
	DeliveryMode,
	EventHandler,
	Flume,
	Probe,
	Retention,
	Topic,
} from "@joaofnds/flume";
import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";
import { FakeProbe, RecordingHandler } from "@joaofnds/flume/testing";

import { asUser } from "./as-user";
import { OpenedFlumes } from "./opened-flumes";

export interface CacheSettings {
	readonly topic: Topic;
	readonly retention: Retention;
	readonly handler?: EventHandler;
	readonly probe?: Probe;
	readonly slots?: number;
}

export function refreshingCache(
	flumes: OpenedFlumes,
	{
		topic,
		retention,
		handler = new RecordingHandler(),
		probe = new FakeProbe(),
		slots,
	}: CacheSettings,
): Flume {
	const flume = flumes.open({
		broker: { authenticator: asUser("billing") },
		probe,
	});

	flume.topic(topic.name, { retention });
	flume.on({ topic: topic.name, subscription: "refresh-cache" }, handler, {
		delivery: DeliveryMode.Broadcast,
		leaseMs: MIN_LEASE_MS,
		slots,
	});

	return flume;
}
