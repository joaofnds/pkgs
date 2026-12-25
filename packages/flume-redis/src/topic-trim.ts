import { Topic } from "@joaofnds/flume";
import { SweptGap, TopicSweep } from "@joaofnds/flume/adapter";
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
import { requireDeleted, StreamGroups, streamDeleted } from "./stream-groups";
import { StreamId } from "./stream-id";
import { PENDING_LISTED, TRIM_OPTIONS, TrimPrecision } from "./sweep-chunk";
import { SweepIntents } from "./sweep-intents";
import { SweepTransactions } from "./sweep-transactions";

const COUNTED_DELETION = "counted-deletion";
const NOTHING_DELETED = "0-0";

type PendingReply = readonly { readonly id: unknown }[];

interface TrimBounds {
	readonly ageCutoff: StreamId;
	readonly nothingTrimmedAt?: string;
}

interface ChunkPlan {
	readonly first: StreamId;
	readonly cutoff: StreamId;
	readonly trims: TrimPrecision;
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

export class TopicTrim {
	constructor(
		private readonly control: RedisConnection,
		private readonly transactions: SweepTransactions,
		private readonly intents: SweepIntents,
	) {}

	async trim({
		topic,
		cutoffServerMs,
		signal,
		counted,
	}: TopicSweep): Promise<void> {
		const ageCutoff = StreamId.firstAt(cutoffServerMs);
		let nothingTrimmedAt: string | undefined;

		while (!signal.aborted) {
			const chunk = await this.trimOnce(topic, { ageCutoff, nothingTrimmedAt });
			if (chunk === "nothing-aged") return;

			const { plan, removed, intent, gaps } = chunk;
			const recorded = await this.intents.settle(
				{ topic, id: intent },
				{ find: async () => gaps, increment: gapIncrement },
			);

			for (const gap of recorded) counted(gap);

			nothingTrimmedAt =
				plan.trims === "approximately" && removed === 0
					? plan.cutoff.toString()
					: undefined;
		}
	}

	private async trimOnce(
		topic: Topic,
		bounds: TrimBounds,
	): Promise<TrimmedChunk | "nothing-aged"> {
		try {
			return await this.transactions.runSweepWork(async (connection) => {
				const plan = await planChunk(connection, topic, bounds);
				if (plan === "nothing-aged") return plan;

				return trimChunk(connection, topic, plan);
			});
		} catch (cause) {
			await requireDeleted(this.control, topicStreamKey(topic), cause);
			return "nothing-aged";
		}
	}
}

async function planChunk(
	connection: RedisConnection,
	topic: Topic,
	{ ageCutoff, nothingTrimmedAt }: TrimBounds,
): Promise<ChunkPlan | "nothing-aged"> {
	const stream = topicStreamKey(topic);

	await connection.watch([sweepIntentKey(topic), retainedStartsKey(topic)]);

	if (await streamDeleted(connection, stream)) return "nothing-aged";

	const info = await connection.xInfoStream(stream);
	const first = maybeFirstEntry(info);
	if (first === undefined || !first.isBefore(ageCutoff)) return "nothing-aged";

	const positions = groupPositions(await connection.xInfoGroups(stream));
	const cutoff = chunkCutoff(positions, { first, ageCutoff });
	const deleted = deletedMark(info);
	const deletedUncounted = await isUncounted(connection, topic, deleted);

	return {
		first,
		cutoff,
		trims: nothingTrimmedAt === cutoff.toString() ? "exactly" : "approximately",
		groups: positions.map(({ name }) => name),
		deleted,
		deletedUncounted,
	};
}

async function isUncounted(
	connection: RedisConnection,
	topic: Topic,
	deleted: string,
): Promise<boolean> {
	if (deleted === NOTHING_DELETED) return false;

	const counted = await connection.hGet(gapsKey(topic), COUNTED_DELETION);

	return deleted !== counted;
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
		.xTrim(stream, "MINID", cutoff.toString(), TRIM_OPTIONS[trims])
		.xInfoStream(stream)
		.xAdd(sweepIntentKey(topic), "*", { trimmed: "topic" })
		.hSet(gapsKey(topic), COUNTED_DELETION, deleted);

	for (const group of groups) {
		transaction.xPendingRange(
			stream,
			group,
			first.toString(),
			`(${cutoff}`,
			PENDING_LISTED,
		);
	}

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
		removedUntil: maybeFirstEntry(after) ?? cutoff,
		removed,
		deletedUncounted,
	});

	return { plan, removed, intent: String(intent), gaps };
}

async function despiteDestroyedGroups<Replies>(
	exec: Promise<Replies>,
): Promise<Replies> {
	try {
		return await exec;
	} catch (cause) {
		if (
			!(cause instanceof MultiErrorReply) ||
			!Array.from(cause.errors()).every((error) =>
				isErrorCode(error, "NOGROUP"),
			)
		) {
			throw cause;
		}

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

	for (const position of positions) {
		const bound = position.lastDelivered.next();
		if (!position.lastDelivered.isBefore(first) && bound.isBefore(cutoff)) {
			cutoff = bound;
		}
	}

	return cutoff;
}

function maybeFirstEntry(info: {
	readonly "first-entry"?: { readonly id: unknown } | null;
}): StreamId | undefined {
	const id = info["first-entry"]?.id;
	return id === undefined ? undefined : StreamId.parse(String(id));
}

function deletedMark(info: {
	readonly "max-deleted-entry-id"?: unknown;
}): string {
	return String(info["max-deleted-entry-id"] ?? NOTHING_DELETED);
}

function groupPositions(groups: StreamGroups): readonly GroupPosition[] {
	return groups.map((group) => ({
		name: String(group.name),
		lastDelivered: StreamId.parse(String(group["last-delivered-id"])),
		deletedOutside: group.lag === null,
	}));
}
