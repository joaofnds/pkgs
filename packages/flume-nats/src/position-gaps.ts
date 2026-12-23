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

export function removedOutside(
	{ delivered }: Pick<ConsumerPosition, "delivered">,
	{ first }: Pick<StreamPurge, "first">,
): boolean {
	return first > delivered + 1;
}
