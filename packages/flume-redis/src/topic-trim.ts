import { SweptGap, Topic, TopicSweep } from "@joaofnds/flume";
import { MultiErrorReply } from "redis";
import { chunkGaps, GroupPosition } from "./chunk-gaps";
import { gapIncrement } from "./gap-totals-store";
import { RedisConnection } from "./redis-connection";
import {
	gapsKey,
	retainedStartsKey,
	sweepIntentKey,
	topicStreamKey,
} from "./redis-keys";
import { isErrorCode } from "./reply-codes";
import { StreamGroups, streamDeleted } from "./stream-groups";
import { StreamId } from "./stream-id";
import { CHUNK_ENTRIES, PENDING_LISTED } from "./sweep-chunk";
import { SweepIntents } from "./sweep-intents";
import { runUntilCommitted, SweepTransactions } from "./sweep-transactions";

/** The field of a topic's gaps hash holding the deletion mark its sweeps last counted, which no subscription's field can be, as each holds a colon. */
const COUNTED_DELETION = "counted-deletion";
/** Redis's `max-deleted-entry-id` of a stream no `XDEL` has touched. */
const NOTHING_DELETED = "0-0";

type PendingReply = readonly { readonly id: unknown }[];

interface TrimBounds {
	readonly ageCutoff: StreamId;
	/** The cutoff the last chunk removed nothing below, which an approximate trim leaves once the entries fill no whole node. */
	readonly exactAt?: string;
}

interface ChunkPlan {
	readonly first: StreamId;
	readonly cutoff: StreamId;
	readonly trims: "approximately" | "exactly";
	readonly groups: readonly string[];
	readonly deleted: string;
	readonly deletedUncounted: boolean;
}

interface TrimmedChunk {
	readonly plan: ChunkPlan;
	readonly removed: number;
	readonly intent: string;
	readonly gaps: readonly SweptGap[];
}

/** Removes a topic's entries stored before a cutoff in chunks, and counts each removed entry a subscription had not acknowledged into its gap totals. */
export class TopicTrim {
	constructor(
		private readonly control: RedisConnection,
		private readonly transactions: SweepTransactions,
		private readonly intents: SweepIntents,
	) {}

	async trim({ topic, cutoffMs, signal, counted }: TopicSweep): Promise<void> {
		const ageCutoff = StreamId.firstAt(cutoffMs);
		let exactAt: string | undefined;

		while (!signal.aborted) {
			const chunk = await this.trimOnce(topic, { ageCutoff, exactAt });
			if (chunk === undefined) return;

			const { plan, removed, intent, gaps } = chunk;
			const recorded = await this.intents.settle(
				{ topic, id: intent },
				{ find: async () => gaps, increment: gapIncrement },
			);

			for (const gap of recorded) counted(gap);

			exactAt =
				plan.trims === "approximately" && removed === 0
					? plan.cutoff.toString()
					: undefined;
		}
	}

	/** A retire may delete the stream after a chunk finds it present. Nothing is left to trim then, and the sweep that finds the retire deletes what the chunk wrote. */
	private async trimOnce(
		topic: Topic,
		bounds: TrimBounds,
	): Promise<TrimmedChunk | undefined> {
		try {
			return await runUntilCommitted(this.transactions, async (connection) => {
				const plan = await planChunk(connection, topic, bounds);

				return plan && trimChunk(connection, topic, plan);
			});
		} catch (cause) {
			if (await streamDeleted(this.control, topicStreamKey(topic)))
				return undefined;

			throw cause;
		}
	}
}

/** What the next chunk trims, nothing once the stream is gone or holds no entry past its age. A retained start or another sweep's intent written after this read aborts the chunk's transaction. */
async function planChunk(
	connection: RedisConnection,
	topic: Topic,
	{ ageCutoff, exactAt }: TrimBounds,
): Promise<ChunkPlan | undefined> {
	const stream = topicStreamKey(topic);

	await connection.watch([sweepIntentKey(topic), retainedStartsKey(topic)]);
	if (await streamDeleted(connection, stream)) return undefined;

	const info = await connection.xInfoStream(stream);
	const first = firstEntry(info);
	if (first === undefined || !first.isBefore(ageCutoff)) return undefined;

	const positions = groupPositions(await connection.xInfoGroups(stream));
	const cutoff = chunkCutoff(positions, { first, ageCutoff });
	const deleted = deletedMark(info);
	const deletedUncounted =
		deleted !== NOTHING_DELETED &&
		deleted !== (await connection.hGet(gapsKey(topic), COUNTED_DELETION));

	return {
		first,
		cutoff,
		trims: exactAt === cutoff.toString() ? "exactly" : "approximately",
		groups: positions.map(({ name }) => name),
		deleted,
		deletedUncounted,
	};
}

async function trimChunk(
	connection: RedisConnection,
	topic: Topic,
	plan: ChunkPlan,
): Promise<TrimmedChunk> {
	const { first, cutoff, trims, groups, deleted, deletedUncounted } = plan;
	const stream = topicStreamKey(topic);
	const transaction = connection
		.multi()
		.xInfoGroups(stream)
		.xTrim(
			stream,
			"MINID",
			cutoff.toString(),
			trims === "exactly"
				? undefined
				: { strategyModifier: "~", LIMIT: CHUNK_ENTRIES },
		)
		.xInfoStream(stream)
		.xAdd(sweepIntentKey(topic), "*", { trimmed: "topic" })
		.hSet(gapsKey(topic), COUNTED_DELETION, deleted);

	for (const group of groups)
		transaction.xPendingRange(
			stream,
			group,
			first.toString(),
			`(${cutoff}`,
			PENDING_LISTED,
		);
	const [atTrim, removed, after, intent, , ...pendingReplies] =
		await despiteDestroyedGroups(transaction.execTyped());
	// node-redis types a transaction only by the commands chained in one
	// expression, so the XPENDING replies added in the loop are untyped.
	const pending = pendingReplies as unknown as readonly PendingReply[];

	const positions = groupPositions(atTrim);
	const trimmed = groups.flatMap((name, index) => {
		const position = positions.find((group) => group.name === name);
		if (position === undefined) return [];

		const ids = pending[index].map(({ id }) => StreamId.parse(String(id)));

		return [{ position, pending: ids }];
	});
	const gaps = chunkGaps(topic, trimmed, {
		first,
		cutoff,
		removedUntil: firstEntry(after) ?? cutoff,
		removed,
		deletedUncounted,
	});

	return { plan, removed, intent: String(intent), gaps };
}

/** A group destroyed after the chunk read the groups fails its `XPENDING` with `NOGROUP` and is missing from the transaction's `XINFO GROUPS`, so the chunk owes it no count, and the transaction's other replies still stand. */
async function despiteDestroyedGroups<Replies>(
	exec: Promise<Replies>,
): Promise<Replies> {
	try {
		return await exec;
	} catch (cause) {
		if (
			!(cause instanceof MultiErrorReply) ||
			![...cause.errors()].every((error) => isErrorCode(error, "NOGROUP"))
		)
			throw cause;

		// node-redis types a failed transaction's replies as errors alone,
		// though every reply but those at its error indexes is the command's own.
		return cause.replies as unknown as Replies;
	}
}

function chunkCutoff(
	positions: readonly GroupPosition[],
	{
		first,
		ageCutoff,
	}: { readonly first: StreamId; readonly ageCutoff: StreamId },
): StreamId {
	let cutoff = ageCutoff;

	for (const { lastDelivered } of positions) {
		const bound = lastDelivered.next();
		if (!lastDelivered.isBefore(first) && bound.isBefore(cutoff))
			cutoff = bound;
	}

	return cutoff;
}

function firstEntry(info: {
	readonly "first-entry"?: { readonly id: unknown } | null;
}): StreamId | undefined {
	const id = info["first-entry"]?.id;

	return id === undefined ? undefined : StreamId.parse(String(id));
}

/** The highest id an `XDEL` removed from the stream, which only a later `XDEL` changes, so each value marks a deletion to count once. */
function deletedMark(info: {
	readonly "max-deleted-entry-id"?: unknown;
}): string {
	return String(info["max-deleted-entry-id"] ?? NOTHING_DELETED);
}

function groupPositions(groups: StreamGroups): GroupPosition[] {
	return groups.map((group) => ({
		name: String(group.name),
		lastDelivered: StreamId.parse(String(group["last-delivered-id"])),
		deletedOutside: group.lag === null,
	}));
}
