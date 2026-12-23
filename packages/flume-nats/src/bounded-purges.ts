import { ParkedExpiry, Topic } from "@joaofnds/flume";
import { JetStreamManager } from "@nats-io/jetstream";
import {
	parkingStreamName,
	parkingSubject,
	subscriptionOfConsumer,
	topicStreamName,
} from "./nats-names";
import { StreamPurge } from "./position-gaps";
import { ParkingBounds } from "./purge-bounds";

/** The most messages one purge of a topic stream removes. */
const PURGE_STEP = 10_000;

/** Whether the purge reached its bound or the signal stopped it before. */
export type PurgeEnd = "finished" | "stopped";

/**
 * Purges the topic stream below `purgeBelow` in steps of at most `PURGE_STEP`
 * messages, from its first sequence. It purges at least once, since a purge
 * that removes nothing still moves each consumer's delivered sequence up to
 * the first message, so a removal outside flume is counted once.
 */
export async function purgeTopic(
	manager: JetStreamManager,
	topic: Topic,
	{ first, purgeBelow }: StreamPurge,
	signal: AbortSignal,
): Promise<PurgeEnd> {
	const last = Math.max(first, purgeBelow);
	let below = first;

	do {
		if (signal.aborted) return "stopped";

		below = Math.min(below + PURGE_STEP, last);
		await manager.streams.purge(topicStreamName(topic), { seq: below });
	} while (below < last);

	return "finished";
}

/** Purges each subscription's parking below its bound, and resolves with what each purge removed. */
export async function purgeParkings(
	manager: JetStreamManager,
	topic: Topic,
	parkings: ParkingBounds,
): Promise<readonly ParkedExpiry[]> {
	const expiries: ParkedExpiry[] = [];

	for (const [consumer, seq] of Object.entries(parkings)) {
		const subscription = subscriptionOfConsumer(topic, consumer);
		if (subscription === undefined) continue;

		const { purged } = await manager.streams.purge(parkingStreamName(topic), {
			filter: parkingSubject(subscription),
			seq,
		});
		if (purged > 0)
			expiries.push({ subscription, count: purged, bound: "exact" });
	}

	return expiries;
}
