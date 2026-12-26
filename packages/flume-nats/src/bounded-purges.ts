import { Topic } from "@joaofnds/flume";
import { ParkedExpiry } from "@joaofnds/flume/adapter";
import { StreamAPI } from "@nats-io/jetstream";

import {
	maybeSubscriptionOfConsumer,
	parkingStreamName,
	parkingSubject,
	topicStreamName,
} from "./nats-names";
import { FIRST_SEQUENCE, ParkingBounds, TopicPurge } from "./purge-bounds";

const PURGE_STEP = 10_000;

export type PurgeEnd = "finished" | "stopped";

export interface PurgingManager {
	readonly streams: Pick<StreamAPI, "purge">;
}

export interface ParkingPurge {
	readonly end: PurgeEnd;
	readonly expiries: readonly ParkedExpiry[];
}

export async function purgeTopic(
	manager: PurgingManager,
	topic: Topic,
	{ first, purgeBelow, storedMessages }: TopicPurge,
	signal: AbortSignal,
): Promise<PurgeEnd> {
	const last = Math.max(first, purgeBelow);
	if (last === FIRST_SEQUENCE) return "finished";

	const step = storedMessages > PURGE_STEP ? PURGE_STEP : last - first;
	let below = first;

	// Purging at the first message stored removes nothing, yet moves each consumer
	// past messages removed outside flume, which every later sweep would count again.
	do {
		if (signal.aborted) return "stopped";

		below = Math.min(below + step, last);
		await manager.streams.purge(topicStreamName(topic), { seq: below });
	} while (below < last);

	return "finished";
}

export async function purgeParkings(
	manager: PurgingManager,
	topic: Topic,
	parkings: ParkingBounds,
	signal: AbortSignal,
): Promise<ParkingPurge> {
	const expiries: ParkedExpiry[] = [];

	for (const [consumer, seq] of Object.entries(parkings)) {
		if (signal.aborted) return { end: "stopped", expiries };

		const subscription = maybeSubscriptionOfConsumer(topic, consumer);
		if (subscription === undefined) continue;

		const purge = await manager.streams.purge(parkingStreamName(topic), {
			filter: parkingSubject(subscription),
			seq,
		});

		if (purge.purged > 0) {
			expiries.push({ subscription, count: purge.purged, bound: "exact" });
		}
	}

	return { end: "finished", expiries };
}
