import { GapCount, Topic } from "@joaofnds/flume";
import { SubscriptionAddress, SweptGap } from "@joaofnds/flume/adapter";

import { maybeSubscriptionOfPosition } from "./redis-position";
import { StreamId } from "./stream-id";
import { PENDING_LISTED } from "./sweep-chunk";

export interface GroupPosition {
	readonly name: string;
	readonly lastDelivered: StreamId;
	readonly deletedOutside: boolean;
}

export interface ChunkRemoval {
	readonly first: StreamId;
	readonly removedUntil: StreamId;
	readonly cutoff: StreamId;
	readonly removed: number;
	readonly deletedUncounted: boolean;
}

export interface TrimmedGroup {
	readonly position: GroupPosition;
	readonly pending: readonly StreamId[];
}

export function chunkGaps(
	topic: Topic,
	groups: readonly TrimmedGroup[],
	removal: ChunkRemoval,
): SweptGap[] {
	return groups.flatMap((group) => {
		const subscription = maybeSubscriptionOfPosition(
			topic,
			group.position.name,
		);
		if (subscription === undefined) return [];

		return groupGaps(subscription, group, removal).filter(
			({ count }) => count > 0,
		);
	});
}

function groupGaps(
	subscription: SubscriptionAddress,
	{ position, pending }: TrimmedGroup,
	removal: ChunkRemoval,
): SweptGap[] {
	const { removedUntil, removed, deletedUncounted } = removal;
	const pendingRemoved = pending.filter((id) =>
		id.isBefore(removedUntil),
	).length;
	const uncountable =
		mayOmitRemoved(pending, removedUntil) ||
		(deletedUncounted && position.deletedOutside);

	return [
		{
			subscription,
			cause: "never-delivered",
			...neverDelivered(position.lastDelivered, {
				...removal,
				notPending: removed - pendingRemoved,
			}),
		},
		{
			subscription,
			cause: "removed-while-pending",
			count: pendingRemoved,
			bound: "exact",
		},
		{
			subscription,
			cause: "unknown",
			count: uncountable ? 1 : 0,
			bound: "unknown",
		},
	];
}

function neverDelivered(
	lastDelivered: StreamId,
	{
		first,
		removedUntil,
		cutoff,
		notPending,
	}: ChunkRemoval & { readonly notPending: number },
): GapCount {
	if (lastDelivered.isBefore(first)) {
		return { count: notPending, bound: "exact" };
	}

	if (
		!lastDelivered.isBefore(removedUntil) ||
		!lastDelivered.next().isBefore(cutoff)
	) {
		return { count: 0, bound: "exact" };
	}

	return { count: notPending, bound: "atMost" };
}

function mayOmitRemoved(
	pending: readonly StreamId[],
	removedUntil: StreamId,
): boolean {
	return pending.at(PENDING_LISTED - 1)?.isBefore(removedUntil) ?? false;
}
