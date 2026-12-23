import { ConsumerInfo } from "@nats-io/jetstream";

export interface ConsumerPosition {
	readonly delivered: number;
	readonly ackFloor: number;
	readonly pending: number;
}

export interface StreamPurge {
	readonly first: number;
	readonly purgeBelow: number;
}

export interface PositionGaps {
	readonly neverDelivered: number;
	readonly removedWhilePending: number;
}

export function positionOf(consumer: ConsumerInfo): ConsumerPosition {
	return {
		delivered: consumer.delivered.stream_seq,
		ackFloor: consumer.ack_floor.stream_seq,
		pending: consumer.num_ack_pending,
	};
}

/**
 * Counts what a purge below `purgeBelow` takes from a consumer, from its
 * stream sequences read before the purge. Both counts are upper bounds: a
 * delivery after the read leaves a counted message lost, and the pending count
 * assumes every pending message lies below the purge.
 */
export function positionGaps(
	{ delivered, ackFloor, pending }: ConsumerPosition,
	{ first, purgeBelow }: StreamPurge,
): PositionGaps {
	const lastRemoved = purgeBelow - 1;
	const beforeFirst = first - 1;

	return {
		neverDelivered: Math.max(0, lastRemoved - Math.max(delivered, beforeFirst)),
		removedWhilePending: Math.min(
			pending,
			Math.max(
				0,
				Math.min(delivered, lastRemoved) - Math.max(ackFloor, beforeFirst),
			),
		),
	};
}

/** A purge moves each consumer's delivered sequence past what it removes, and a server limit does not, so a first sequence above the next one to deliver means a limit set outside flume removed messages the consumer had yet to receive. */
export function removedOutside(
	{ delivered }: Pick<ConsumerPosition, "delivered">,
	{ first }: Pick<StreamPurge, "first">,
): boolean {
	return first > delivered + 1;
}
