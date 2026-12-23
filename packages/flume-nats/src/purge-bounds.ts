import { ParkingSweep, Topic, TopicSweep } from "@joaofnds/flume";
import { JetStreamManager, StreamInfo } from "@nats-io/jetstream";
import { unlessMissing } from "./jetstream-answers";
import { consumerName, parkingStreamName, parkingSubject } from "./nats-names";
import { StreamPurge } from "./position-gaps";
import { firstOnSubject, firstStoredSince } from "./stream-lookups";

/** Each competing consumer's parking sequence, below which a purge of its parking removes messages. */
export type ParkingBounds = Readonly<Record<string, number>>;

/** The furthest a sweep may purge, whatever a record written to the topic says. */
export interface PurgeBounds extends StreamPurge {
	readonly parkings: ParkingBounds;
}

/** What the sweep's cutoffs allow, with nothing to purge of a topic stream that does not exist. */
export async function purgeBounds(
	manager: JetStreamManager,
	{ topic, cutoffMs, parkings }: TopicSweep,
	info: StreamInfo | undefined,
): Promise<PurgeBounds> {
	const parkingBounds = await boundsOfParkings(manager, topic, parkings);
	if (info === undefined)
		return { first: 0, purgeBelow: 0, parkings: parkingBounds };

	const first = info.state.first_seq;
	const below = await sequenceAt(manager, info, cutoffMs);

	return {
		first,
		purgeBelow: Math.max(first, below),
		parkings: parkingBounds,
	};
}

/** Each parking `recorded` names, lowered to what `allowed` lets a purge remove, and none that `allowed` lacks. */
export function parkingsWithin({
	recorded,
	allowed,
}: {
	readonly recorded: ParkingBounds;
	readonly allowed: ParkingBounds;
}): ParkingBounds {
	const kept: Record<string, number> = {};

	for (const [consumer, sequence] of Object.entries(recorded)) {
		const bound = allowed[consumer];
		if (bound !== undefined) kept[consumer] = Math.min(sequence, bound);
	}

	return kept;
}

/**
 * The first sequence the parking stream stored at or after each parking's
 * cutoff, for each parking that holds anything below it. A purge filtered to
 * the subscription's subject below that sequence removes exactly its messages
 * stored before the cutoff.
 */
async function boundsOfParkings(
	manager: JetStreamManager,
	topic: Topic,
	parkings: readonly ParkingSweep[],
): Promise<ParkingBounds> {
	const stream = parkingStreamName(topic);
	const info = await unlessMissing(() => manager.streams.info(stream));
	if (info === undefined) return {};

	const bounds: Record<string, number> = {};

	for (const { subscription, cutoffMs } of parkings) {
		const below = await sequenceAt(manager, info, cutoffMs);
		const firstParked = await firstOnSubject(manager, {
			stream,
			subject: parkingSubject(subscription),
			from: info.state.first_seq,
		});
		if (firstParked !== undefined && firstParked.seq < below)
			bounds[consumerName(subscription)] = below;
	}

	return bounds;
}

/** The first sequence stored at or after `cutoffMs`, or the next one the stream stores. */
async function sequenceAt(
	manager: JetStreamManager,
	info: StreamInfo,
	cutoffMs: number,
): Promise<number> {
	const stored = await firstStoredSince(manager, info.config.name, cutoffMs);

	return stored?.seq ?? info.state.last_seq + 1;
}
