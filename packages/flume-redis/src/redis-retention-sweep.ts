import {
	GapCount,
	GapTotals,
	ParkedExpiryTotals,
	RetentionStrategy,
	RetentionSweep,
	SubscriptionAddress,
	SubscriptionGaps,
	SweptGap,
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

const NOTHING_EXPIRED: ParkedExpiryTotals = { expired: 0, unknown: 0 };

const GAP_FIELDS = ["never", "neverAtMost", "pending", "unknown"] as const;

type GapField = (typeof GAP_FIELDS)[number];

interface GroupPosition {
	readonly name: string;
	readonly lastDelivered: StreamId;
}

type Chunk =
	| { readonly kind: "done" }
	| {
			readonly kind: "trimmed";
			readonly cutoff: StreamId;
			readonly exact: boolean;
			readonly removed: number;
			readonly intent: string;
			readonly counts: readonly SweptGap[];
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
		counted,
	}: TopicSweep): Promise<void> {
		await this.trimAcknowledgedStreams(topic, strategy);
		await this.settleDeadIntents(topic, periodMs, counted);

		const cutoff = StreamId.parse(`${Math.ceil(cutoffMs)}-0`);
		let exactAt: string | undefined;

		while (!signal.aborted) {
			const chunk = await this.transactions.run((connection) =>
				trimChunk(connection, topic, cutoff, exactAt),
			);
			if (chunk.kind === "done") return;

			const recorded = await this.transactions.run((connection) =>
				recordCounts(connection, topic, chunk.intent, chunk.counts),
			);
			for (const gap of recorded) counted(gap);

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
		counted: (gap: SweptGap) => void,
	): Promise<void> {
		const deadBeforeMs = serverTimeMs(await this.control.time()) - 2 * periodMs;
		const intents = await this.control.xRange(sweepIntentKey(topic), "-", "+");

		for (const { id, message } of intents ?? []) {
			if (Number(message.at) >= deadBeforeMs) continue;

			const settled = await this.transactions.run((connection) =>
				settleIntent(connection, topic, id),
			);
			for (const gap of settled) counted(gap);
		}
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
				: [{ subscription, totals: totalsOf(count), parked: NOTHING_EXPIRED }];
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
	const counts = positions.flatMap(({ name }, index): SweptGap[] => {
		const subscription = subscriptionOfGroup(topic, name);
		const position = atTrim.find((group) => group.name === name);
		if (subscription === undefined || position === undefined) return [];

		const listed = (pending[index] ?? []).map(({ id }) =>
			StreamId.parse(String(id)),
		);
		const pendingCount = listed.filter((id) =>
			id.isBefore(removedUntil),
		).length;
		const gaps: SweptGap[] = [
			{
				subscription,
				cause: "never-delivered",
				...neverDelivered(position.lastDelivered, {
					first,
					removedUntil,
					cutoff,
					notPending: removed - pendingCount,
				}),
			},
			{
				subscription,
				cause: "removed-while-pending",
				count: pendingCount,
				bound: "exact",
			},
			{
				subscription,
				cause: "unknown",
				count: truncated(listed, removedUntil) ? 1 : 0,
				bound: "unknown",
			},
		];
		return gaps.filter(({ count }) => count > 0);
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
	counts: readonly SweptGap[],
): Promise<readonly SweptGap[]> {
	await connection.watch(sweepIntentKey(topic));
	if (!(await intentStands(connection, topic, intent))) return [];

	return committedCounts(connection, topic, intent, counts);
}

/** Adds the counts to the totals and removes the intent in one transaction, and returns the counts it added. */
async function committedCounts(
	connection: RedisConnection,
	topic: Topic,
	intent: string,
	counts: readonly SweptGap[],
): Promise<readonly SweptGap[]> {
	const transaction = connection.multi();
	for (const gap of counts)
		transaction.hIncrBy(
			gapsKey(topic),
			field(gap.subscription, gapField(gap)),
			gap.count,
		);
	transaction.xDel(sweepIntentKey(topic), intent);

	return (await committedUnlessSettled(transaction)) ? counts : [];
}

function gapField({ cause, bound }: SweptGap): GapField {
	if (cause === "removed-while-pending") return "pending";
	if (cause === "unknown") return "unknown";
	return bound === "exact" ? "never" : "neverAtMost";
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
): Promise<readonly SweptGap[]> {
	await connection.watch(sweepIntentKey(topic));
	if (!(await intentStands(connection, topic, intent))) return [];

	const groups = await connection.xInfoGroups(topicStreamKey(topic));
	const counts = groupPositions(groups).flatMap(({ name }): SweptGap[] => {
		const subscription = subscriptionOfGroup(topic, name);
		return subscription === undefined
			? []
			: [{ subscription, cause: "unknown", count: 1, bound: "unknown" }];
	});

	return committedCounts(connection, topic, intent, counts);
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
}): Promise<boolean> {
	try {
		await transaction.exec();
		return true;
	} catch (cause) {
		if (!(cause instanceof WatchError)) throw cause;
		return false;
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
