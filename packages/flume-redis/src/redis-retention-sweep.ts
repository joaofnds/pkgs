import {
	GapCount,
	GapTotals,
	RetentionStrategy,
	RetentionSweep,
	SubscriptionAddress,
	SubscriptionGaps,
	Topic,
	TopicSweep,
} from "@joaofnds/flume";
import { WatchError } from "redis";
import { RedisConnection } from "./redis-connection";
import {
	gapsKey,
	groupName,
	redriveStreamKey,
	retainedStartsKey,
	subscriptionIndexKey,
	subscriptionOfGroup,
	sweepIntentKey,
	topicStreamKey,
} from "./redis-keys";
import { RedisTransactions } from "./redis-transactions";
import { StreamId } from "./stream-id";
import { trimAcknowledged } from "./trim-acknowledged";

const CHUNK_ENTRIES = 10_000;
/** One more than a chunk removes approximately, so a full reply shows a removal above any approximate chunk's. */
const PENDING_LISTED = CHUNK_ENTRIES + 1;

const GAP_FIELDS = ["never", "neverAtMost", "pending", "unknown"] as const;

type GapField = (typeof GAP_FIELDS)[number];

interface GroupPosition {
	readonly name: string;
	readonly lastDelivered: StreamId;
}

interface ChunkCount {
	readonly subscription: SubscriptionAddress;
	readonly never: GapCount;
	readonly pending: number;
	readonly unknown: number;
}

type Chunk =
	| { readonly kind: "done" }
	| {
			readonly kind: "trimmed";
			readonly cutoff: StreamId;
			readonly exact: boolean;
			readonly removed: number;
			readonly intent: string;
			readonly counts: readonly ChunkCount[];
	  };

/**
 * Removes what every subscription acknowledged from an untilAcknowledged
 * topic's stream and from each subscription's redrive stream, then removes the
 * topic's entries stored before the cutoff in chunks, and counts each removed
 * entry a subscription had not acknowledged into its gap totals.
 */
export class RedisRetentionSweep implements RetentionSweep {
	constructor(
		private readonly control: RedisConnection,
		private readonly transactions: RedisTransactions,
	) {}

	async sweep({
		topic,
		strategy,
		cutoffMs,
		periodMs,
		signal,
	}: TopicSweep): Promise<void> {
		await this.trimAcknowledgedStreams(topic, strategy);
		await this.settleDeadIntents(topic, periodMs);

		const cutoff = StreamId.parse(`${Math.ceil(cutoffMs)}-0`);
		let exactAt: string | undefined;

		while (!signal.aborted) {
			const chunk = await this.transactions.run((connection) =>
				trimChunk(connection, topic, cutoff, exactAt),
			);
			if (chunk.kind === "done") return;

			await this.transactions.run((connection) =>
				recordCounts(connection, topic, chunk.intent, chunk.counts),
			);
			exactAt =
				!chunk.exact && chunk.removed === 0
					? chunk.cutoff.toString()
					: undefined;
		}
	}

	/** Uses no transaction, so it runs ahead of the steps that need one and frees memory where the server refuses them. */
	private async trimAcknowledgedStreams(
		topic: Topic,
		strategy: RetentionStrategy,
	): Promise<void> {
		if (strategy === "untilAcknowledged")
			await this.trimPresent(topicStreamKey(topic), "everything");

		const groups = await this.control.sMembers(subscriptionIndexKey(topic));
		for (const group of groups) {
			const subscription = subscriptionOfGroup(topic, group);
			if (subscription !== undefined)
				await this.trimPresent(redriveStreamKey(subscription), "nothing");
		}
	}

	private async trimPresent(
		stream: string,
		withoutGroups: "everything" | "nothing",
	): Promise<void> {
		if ((await this.control.exists(stream)) === 0) return;

		await trimAcknowledged(this.control, stream, withoutGroups);
	}

	/** An intent older than twice the period belongs to a sweep that died between its trim and its count. */
	private async settleDeadIntents(
		topic: Topic,
		periodMs: number,
	): Promise<void> {
		const deadBeforeMs = serverTimeMs(await this.control.time()) - 2 * periodMs;
		const intents = await this.control.xRange(sweepIntentKey(topic), "-", "+");

		for (const { id, message } of intents ?? [])
			if (Number(message.at) < deadBeforeMs)
				await this.transactions.run((connection) =>
					settleIntent(connection, topic, id),
				);
	}

	async gaps(topic: Topic): Promise<readonly SubscriptionGaps[]> {
		const fields = await this.control.hGetAll(gapsKey(topic));
		const counts = new Map<string, Record<GapField, number>>();

		for (const [field, value] of Object.entries(fields)) {
			const separator = field.lastIndexOf(":");
			const group = field.slice(0, separator);
			const cause = field.slice(separator + 1);
			if (!isGapField(cause)) continue;

			const current = counts.get(group) ?? {
				never: 0,
				neverAtMost: 0,
				pending: 0,
				unknown: 0,
			};
			current[cause] = Number(value);
			counts.set(group, current);
		}

		return [...counts].flatMap(([group, count]) => {
			const subscription = subscriptionOfGroup(topic, group);
			return subscription === undefined
				? []
				: [{ subscription, totals: totalsOf(count) }];
		});
	}
}

async function trimChunk(
	connection: RedisConnection,
	topic: Topic,
	ageCutoff: StreamId,
	exactAt: string | undefined,
): Promise<Chunk> {
	const stream = topicStreamKey(topic);
	await connection.watch([sweepIntentKey(topic), retainedStartsKey(topic)]);
	if ((await connection.exists(stream)) === 0) return { kind: "done" };

	const first = firstEntry(await connection.xInfoStream(stream));
	if (first === undefined || !first.isBefore(ageCutoff))
		return { kind: "done" };

	const positions = groupPositions(await connection.xInfoGroups(stream));
	const cutoff = chunkCutoff(positions, first, ageCutoff);
	const exact = exactAt === cutoff.toString();
	const atMs = serverTimeMs(await connection.time());

	const transaction = connection
		.multi()
		.xInfoGroups(stream)
		.xTrim(
			stream,
			"MINID",
			cutoff.toString(),
			exact ? undefined : { strategyModifier: "~", LIMIT: CHUNK_ENTRIES },
		)
		.xInfoStream(stream)
		.xAdd(sweepIntentKey(topic), "*", { at: `${atMs}` });
	for (const { name } of positions)
		transaction.xPendingRange(
			stream,
			name,
			first.toString(),
			`(${cutoff}`,
			PENDING_LISTED,
		);
	const [groups, removed, after, intent, ...pendingReplies] =
		await transaction.execTyped();
	// node-redis types a transaction only by the commands chained in one
	// expression, so the XPENDING replies added in the loop are untyped.
	const pending = pendingReplies as unknown as PendingRangeReply[];

	const removedUntil = firstEntry(after) ?? ageCutoff;
	const atTrim = groupPositions(groups);
	const counts = positions.flatMap(({ name }, index): ChunkCount[] => {
		const subscription = subscriptionOfGroup(topic, name);
		const position = atTrim.find((group) => group.name === name);
		if (subscription === undefined || position === undefined) return [];

		const listed = (pending[index] ?? []).map(({ id }) =>
			StreamId.parse(String(id)),
		);
		const pendingCount = listed.filter((id) =>
			id.isBefore(removedUntil),
		).length;
		return [
			{
				subscription,
				never: neverDelivered(position.lastDelivered, {
					first,
					removedUntil,
					cutoff,
					notPending: removed - pendingCount,
				}),
				pending: pendingCount,
				unknown: truncated(listed, removedUntil) ? 1 : 0,
			},
		];
	});

	return {
		kind: "trimmed",
		cutoff,
		exact,
		removed,
		intent: String(intent),
		counts,
	};
}

type PendingRangeReply = readonly { readonly id: unknown }[];

async function recordCounts(
	connection: RedisConnection,
	topic: Topic,
	intent: string,
	counts: readonly ChunkCount[],
): Promise<void> {
	await connection.watch(sweepIntentKey(topic));
	if (!(await intentStands(connection, topic, intent))) return;

	const transaction = connection.multi();
	for (const { subscription, never, pending, unknown } of counts) {
		if (never.count > 0)
			transaction.hIncrBy(
				gapsKey(topic),
				field(subscription, never.bound === "exact" ? "never" : "neverAtMost"),
				never.count,
			);
		if (pending > 0)
			transaction.hIncrBy(
				gapsKey(topic),
				field(subscription, "pending"),
				pending,
			);
		if (unknown > 0)
			transaction.hIncrBy(
				gapsKey(topic),
				field(subscription, "unknown"),
				unknown,
			);
	}
	transaction.xDel(sweepIntentKey(topic), intent);
	await committedUnlessSettled(transaction);
}

interface RemovedRange {
	readonly first: StreamId;
	readonly removedUntil: StreamId;
	readonly cutoff: StreamId;
	readonly notPending: number;
}

/**
 * Every entry the chunk removed lies at or past `first` and below both
 * `removedUntil` and `cutoff`. A group below `first` received none of them,
 * and one at or past either end received them all. A group in between read
 * into the range after the chunk read positions, so what it did not hold is
 * at most what it never received.
 */
function neverDelivered(
	lastDelivered: StreamId,
	{ first, removedUntil, cutoff, notPending }: RemovedRange,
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

function totalsOf({
	never,
	neverAtMost,
	pending,
	unknown,
}: Record<GapField, number>): GapTotals {
	return {
		neverDelivered: {
			count: never + neverAtMost,
			bound: neverAtMost > 0 ? "atMost" : "exact",
		},
		removedWhilePending: { count: pending, bound: "exact" },
		unknown,
	};
}

/** A full reply whose last id the chunk removed may have left out further removed pending entries. */
function truncated(
	listed: readonly StreamId[],
	removedUntil: StreamId,
): boolean {
	return listed.at(PENDING_LISTED - 1)?.isBefore(removedUntil) ?? false;
}

async function settleIntent(
	connection: RedisConnection,
	topic: Topic,
	intent: string,
): Promise<void> {
	await connection.watch(sweepIntentKey(topic));
	if (!(await intentStands(connection, topic, intent))) return;

	const groups = await connection.xInfoGroups(topicStreamKey(topic));
	const transaction = connection.multi();
	for (const { name } of groupPositions(groups)) {
		const subscription = subscriptionOfGroup(topic, name);
		if (subscription !== undefined)
			transaction.hIncrBy(gapsKey(topic), field(subscription, "unknown"), 1);
	}
	transaction.xDel(sweepIntentKey(topic), intent);
	await committedUnlessSettled(transaction);
}

async function intentStands(
	connection: RedisConnection,
	topic: Topic,
	intent: string,
): Promise<boolean> {
	const entries = await connection.xRange(
		sweepIntentKey(topic),
		intent,
		intent,
	);
	return (entries ?? []).length > 0;
}

/** A write to the intent stream after the watch aborts the transaction, and a later sweep settles what it left. */
async function committedUnlessSettled(transaction: {
	exec(): Promise<unknown>;
}): Promise<void> {
	try {
		await transaction.exec();
	} catch (cause) {
		if (!(cause instanceof WatchError)) throw cause;
	}
}

function serverTimeMs([seconds, micros]: readonly unknown[]): number {
	return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
}

function field(subscription: SubscriptionAddress, cause: GapField): string {
	return `${groupName(subscription)}:${cause}`;
}

function isGapField(cause: string): cause is GapField {
	return GAP_FIELDS.some((field) => field === cause);
}

function firstEntry(info: {
	readonly "first-entry"?: { readonly id: unknown } | null;
}): StreamId | undefined {
	const entry = info["first-entry"];
	return entry === null || entry === undefined
		? undefined
		: StreamId.parse(String(entry.id));
}

function groupPositions(
	groups: readonly {
		readonly name: unknown;
		readonly "last-delivered-id": unknown;
	}[],
): GroupPosition[] {
	return groups.map((group) => ({
		name: String(group.name),
		lastDelivered: StreamId.parse(String(group["last-delivered-id"])),
	}));
}

function chunkCutoff(
	positions: readonly GroupPosition[],
	first: StreamId,
	ageCutoff: StreamId,
): StreamId {
	let cutoff = ageCutoff;
	for (const { lastDelivered } of positions) {
		const bound = lastDelivered.next();
		if (!lastDelivered.isBefore(first) && bound.isBefore(cutoff))
			cutoff = bound;
	}
	return cutoff;
}
