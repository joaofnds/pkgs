import { TopicSweep } from "@joaofnds/flume/adapter";
import { JetStreamManager, StreamInfo } from "@nats-io/jetstream";

import { maybeMissing } from "./jetstream-answers";
import { consumerName, parkingStreamName, parkingSubject } from "./nats-names";
import { StreamPurge } from "./position-gaps";
import { maybeFirstOnSubject, maybeFirstStoredSince } from "./stream-lookups";

export const FIRST_SEQUENCE = 1;

export type ParkingBounds = Readonly<Record<string, number>>;

export interface TopicPurge extends StreamPurge {
	readonly storedMessages: number;
}

export interface PurgeBounds extends TopicPurge {
	readonly parkings: ParkingBounds;
}

export async function purgeBounds(
	manager: JetStreamManager,
	sweep: TopicSweep,
	info: StreamInfo | undefined,
): Promise<PurgeBounds> {
	const parkings = await boundsOfParkings(manager, sweep);
	if (info === undefined) {
		return {
			first: FIRST_SEQUENCE,
			purgeBelow: FIRST_SEQUENCE,
			storedMessages: 0,
			parkings,
		};
	}

	const first = Math.max(FIRST_SEQUENCE, info.state.first_seq);
	const below = await sequenceAt(manager, info, sweep.cutoffServerMs);

	return {
		first,
		purgeBelow: Math.max(first, below),
		storedMessages: info.state.messages,
		parkings,
	};
}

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

async function boundsOfParkings(
	manager: JetStreamManager,
	{ topic, parkings, signal }: TopicSweep,
): Promise<ParkingBounds> {
	const stream = parkingStreamName(topic);
	const info = await maybeMissing(() => manager.streams.info(stream));
	if (info === undefined) return {};

	const bounds: Record<string, number> = {};

	for (const { subscription, cutoffServerMs } of parkings) {
		if (signal.aborted) break;

		const below = await sequenceAt(manager, info, cutoffServerMs);
		const firstParked = await maybeFirstOnSubject(manager, {
			stream,
			subject: parkingSubject(subscription),
			from: info.state.first_seq,
		});

		if (firstParked !== undefined && firstParked.seq < below) {
			bounds[consumerName(subscription)] = below;
		}
	}

	return bounds;
}

async function sequenceAt(
	manager: JetStreamManager,
	info: StreamInfo,
	cutoffServerMs: number,
): Promise<number> {
	const stored = await maybeFirstStoredSince(
		manager,
		info.config.name,
		cutoffServerMs,
	);
	return stored?.seq ?? info.state.last_seq + 1;
}
