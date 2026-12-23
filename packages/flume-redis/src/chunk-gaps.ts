import {
	GapCount,
	SubscriptionAddress,
	SweptGap,
	Topic,
} from "@joaofnds/flume";
import { subscriptionOfPosition } from "./redis-position";
import { StreamId } from "./stream-id";
import { PENDING_LISTED } from "./sweep-chunk";

export interface GroupPosition {
	readonly name: string;
	readonly lastDelivered: StreamId;
	/** Trims leave `lag` defined, so a nil one means an `XDEL` outside flume removed an entry the group has yet to read. */
	readonly deletedOutside: boolean;
}

/** Every entry a chunk removed lies at or past `first` and below both `removedUntil` and `cutoff`. */
export interface ChunkRemoval {
	readonly first: StreamId;
	readonly removedUntil: StreamId;
	readonly cutoff: StreamId;
	readonly removed: number;
	/** A deletion outside flume that no sweep has counted yet. */
	readonly deletedUncounted: boolean;
}

export interface TrimmedGroup {
	/** The group's position in the transaction that trimmed. */
	readonly position: GroupPosition;
	/** The entries the group had pending in the chunk's range, up to `PENDING_LISTED` of them. */
	readonly pending: readonly StreamId[];
}

/** What one trim took from each group: entries it never delivered, entries it removed while pending, and one gap of unknown size where the pending list came back truncated or a deletion outside flume is still uncounted. */
export function chunkGaps(
	topic: Topic,
	groups: readonly TrimmedGroup[],
	removal: ChunkRemoval,
): SweptGap[] {
	return groups.flatMap((group) => {
		const subscription = subscriptionOfPosition(topic, group.position.name);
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
		truncated(pending, removedUntil) ||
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

/**
 * A group below `first` received none of the removed entries, and one at or
 * past either end received them all. A group in between read into the range
 * after the chunk read positions, so what it did not hold is at most what it
 * never received.
 */
function neverDelivered(
	lastDelivered: StreamId,
	{
		first,
		removedUntil,
		cutoff,
		notPending,
	}: ChunkRemoval & { readonly notPending: number },
): GapCount {
	if (lastDelivered.isBefore(first))
		return { count: notPending, bound: "exact" };

	if (
		!lastDelivered.isBefore(removedUntil) ||
		!lastDelivered.next().isBefore(cutoff)
	)
		return { count: 0, bound: "exact" };

	return { count: notPending, bound: "atMost" };
}

/** A full list whose last id the chunk removed may have left out further removed pending entries. */
function truncated(
	pending: readonly StreamId[],
	removedUntil: StreamId,
): boolean {
	return pending.at(PENDING_LISTED - 1)?.isBefore(removedUntil) ?? false;
}
