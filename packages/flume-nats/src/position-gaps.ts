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
