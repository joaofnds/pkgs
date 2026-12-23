import {
	GapCount,
	GapTotals,
	InstancePosition,
	LostResource,
	ObservedPosition,
	ParkedExpiry,
	ParkingSweep,
	PermittedSteps,
	PositionActivity,
	PositionObservation,
	RetentionSweep,
	SHORTEST_SWEEP_SHARE,
	SubscriptionAddress,
	SubscriptionBacklog,
	SubscriptionGaps,
	SweepPermissions,
	SweepRefusedError,
	SweptGap,
	Topic,
	TopicSweep,
} from "@joaofnds/flume";
import { MultiErrorReply, WatchError } from "redis";
import {
	groupsOf,
	isErrorCode,
	RedisConnection,
	streamDeleted,
} from "./redis-connection";
import {
	gapsKey,
	groupName,
	MARK_TTL_MS,
	parkingStreamKey,
	redriveStreamKey,
	retainedStartsKey,
	subscriptionIndexKey,
	subscriptionOfGroup,
	sweepIntentKey,
	sweepLockKey,
	topicStreamKey,
	unparkMarkKey,
} from "./redis-keys";
import {
	instancePositionGroup,
	instancePositionOfGroup,
	subscriptionOfPosition,
} from "./redis-position";
import { StreamId } from "./stream-id";
import { trimAcknowledged } from "./trim-acknowledged";

/** The transaction queue as the sweep reads it: each section runs behind every park and record write queued before it starts. */
export interface SweepTransactions {
	runSweepWork<T>(
		section: (connection: RedisConnection) => Promise<T>,
	): Promise<T>;
}

const CHUNK_ENTRIES = 10_000;
/** One more than a chunk removes approximately, so a full reply shows a removal above any approximate chunk's. */
const PENDING_LISTED = CHUNK_ENTRIES + 1;
/** A retained start or another sweep's intent aborts a chunk, and the retry reads the groups again. */
const CHUNK_RETRIES = 10;
/** The dead intents one read returns and settles before the sweep checks its period again. */
const INTENTS_SETTLED = 100;
/** The field of a topic's gaps hash holding the deletion mark its sweeps last counted, which no subscription's field can be, as each holds a colon. */
const COUNTED_DELETION = "counted-deletion";
/** The mark of a broadcast group with no consumer, which stays the same for as long as no instance reads the group. */
const NO_READER = "no-reader";
/** Redis's `max-deleted-entry-id` of a stream no `XDEL` has touched. */
const NOTHING_DELETED = "0-0";

const GAP_FIELDS = [
	"never",
	"neverAtMost",
	"pending",
	"unknown",
	"parkedExpired",
	"parkedUnknown",
] as const;

type GapField = (typeof GAP_FIELDS)[number];

interface GroupPosition {
	readonly name: string;
	readonly lastDelivered: StreamId;
	/** Trims leave `lag` defined, so a nil one means an `XDEL` outside flume removed an entry the group has yet to read. */
	readonly deletedOutside: boolean;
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

type Claim = "claimed" | "held" | "refused";

interface Increment {
	readonly field: string;
	readonly count: number;
}

/**
 * Removes what every subscription acknowledged from an untilAcknowledged
 * topic's stream and from each subscription's redrive stream, then removes the
 * topic's entries stored before the cutoff in chunks, and counts each removed
 * entry a subscription had not acknowledged into its gap totals. Then it
 * removes each subscription's parked messages stored before its parking's
 * cutoff, and counts them into its expired parked messages.
 */
export class RedisRetentionSweep implements RetentionSweep {
	private readonly permissions = new SweepPermissions((cause) =>
		isErrorCode(cause, "NOPERM"),
	);
	/** Kept apart from the sweep's steps, so an instance refused an observation still takes the topic's sweep lock. */
	private readonly observations = new SweepPermissions((cause) =>
		isErrorCode(cause, "NOPERM"),
	);

	/** Counts the control connection's connects, so two observations a reconnect separates read as made on different connections. */
	private connects = 0;

	constructor(
		private readonly control: RedisConnection,
		private readonly transactions: SweepTransactions,
		private readonly instanceId: string,
	) {
		control.on("ready", () => {
			this.connects += 1;
		});
	}

	/** Reads each broadcast group's consumer: its idle time counts from its instance's last read or extension, and a group no instance reads shows no reader. A refusal for permission is reported once, and later observations of the topic show no position. */
	async observePositions(topic: Topic): Promise<PositionObservation> {
		const connection = String(this.connects);
		const steps = this.observations.steps(topic);
		const positions = await steps.run("observe", () => this.positionsOf(topic));
		const refusal = steps.refusal();
		if (refusal !== undefined) throw refusal;

		return { connection, positions: positions ?? [] };
	}

	/** Destroying a group another instance destroyed first, or one on a stream a retire deleted, succeeds. A refusal for permission is reported once, and later deletes on the topic are skipped. */
	async deleteInstancePosition(position: InstancePosition): Promise<void> {
		const { topic } = position.subscription;
		const steps = this.observations.steps(topic);
		await steps.run("destroy", () => this.destroyGroup(position));
		const refusal = steps.refusal();
		if (refusal !== undefined) throw refusal;
	}

	private async positionsOf(topic: Topic): Promise<ObservedPosition[]> {
		const stream = topicStreamKey(topic);
		const positions: ObservedPosition[] = [];

		for (const { name } of await groupsOf(this.control, stream)) {
			const position = instancePositionOfGroup(topic, name);
			if (position === undefined) continue;

			const activity = await this.activityOf({
				stream,
				group: name,
				consumer: position.instanceId,
			});
			if (activity !== undefined) positions.push({ ...position, activity });
		}

		return positions;
	}

	private async destroyGroup(position: InstancePosition): Promise<void> {
		const stream = topicStreamKey(position.subscription.topic);
		try {
			await this.control.xGroupDestroy(stream, instancePositionGroup(position));
		} catch (cause) {
			if (!(await streamDeleted(this.control, stream))) throw cause;
		}
	}

	/** A group destroyed since the listing has no activity left to read. */
	private async activityOf({
		stream,
		group,
		consumer,
	}: {
		readonly stream: string;
		readonly group: string;
		readonly consumer: string;
	}): Promise<PositionActivity | undefined> {
		let consumers: Awaited<ReturnType<RedisConnection["xInfoConsumers"]>>;
		try {
			consumers = await this.control.xInfoConsumers(stream, group);
		} catch (cause) {
			if (isErrorCode(cause, "NOGROUP")) return undefined;
			if (await streamDeleted(this.control, stream)) return undefined;
			throw cause;
		}

		const reader = consumers.find(({ name }) => name === consumer);
		return reader === undefined
			? { kind: "marked", mark: NO_READER }
			: { kind: "idle", idleMs: reader.idle };
	}

	/** An instance that lacks the rights for a step leaves the lock alone, so an instance that holds them sweeps the topic each period. */
	async sweep(sweep: TopicSweep): Promise<void> {
		const { topic, periodMs } = sweep;
		const steps = this.permissions.steps(topic);
		let claim: Claim | undefined;
		try {
			if (!steps.lacksRights)
				claim = await steps.run(sweepLockKey(topic), () =>
					this.claim(topic, periodMs),
				);
		} catch (cause) {
			throw refusalOf(cause);
		}
		if (claim === "held") return;

		try {
			await this.runSteps(steps, sweep);
		} catch (cause) {
			await this.release(topic);
			throw refusalOf(cause);
		}

		const refusal = steps.refusal();
		if (refusal === undefined) return;

		await this.release(topic);
		throw refusal;
	}

	private async runSteps(
		steps: PermittedSteps,
		{
			topic,
			strategy,
			cutoffMs,
			periodMs,
			signal,
			counted,
			parkings,
			expired,
		}: TopicSweep,
	): Promise<void> {
		const stream = topicStreamKey(topic);
		if (strategy === "untilAcknowledged")
			await steps.run(stream, () =>
				this.trimPresent(stream, "everything", signal),
			);
		await steps.run(subscriptionIndexKey(topic), () =>
			this.trimRedriveStreams(steps, topic, signal),
		);
		await steps.run(sweepIntentKey(topic), () =>
			this.settleDeadIntents(topic, periodMs, { signal, counted, expired }),
		);
		await steps.run(stream, () =>
			this.trimTopic(topic, cutoffMs, { signal, counted }),
		);

		for (const parking of parkings)
			await steps.run(parkingStreamKey(parking.subscription), () =>
				this.trimParking(parking, { signal, expired }),
			);
	}

	/** A sweep that failed saves no other instance any work, so it frees the topic for another instance to sweep this period. */
	private async release(topic: Topic): Promise<void> {
		const lock = sweepLockKey(topic);
		try {
			await this.transactions.runSweepWork(async (connection) => {
				await connection.watch(lock);
				if ((await connection.get(lock)) !== this.instanceId) return;

				await connection.multi().del(lock).exec();
			});
		} catch {
			// A failed release must not hide the sweep's failure, and the lock expires within the period.
		}
	}

	/** The lock saves duplicate work alone, since every step is correct without it, so a sweep the server refuses it for memory runs all the same. It ends before its holder's next sweep is due, which would otherwise find it held and skip the period. */
	private async claim(topic: Topic, periodMs: number): Promise<Claim> {
		try {
			const reply = await this.control.set(
				sweepLockKey(topic),
				this.instanceId,
				{
					condition: "NX",
					expiration: {
						type: "PX",
						value: Math.floor(SHORTEST_SWEEP_SHARE * periodMs),
					},
				},
			);
			return reply === null ? "held" : "claimed";
		} catch (cause) {
			if (isErrorCode(cause, "OOM")) return "refused";

			throw cause;
		}
	}

	/** A retire may delete the stream after a chunk finds it present. Nothing is left to trim then, and the sweep that finds the retire deletes what the chunk wrote. */
	private async trimTopic(
		topic: Topic,
		cutoffMs: number,
		{ signal, counted }: Pick<TopicSweep, "signal" | "counted">,
	): Promise<void> {
		const cutoff = StreamId.parse(`${Math.ceil(cutoffMs)}-0`);
		let exactAt: string | undefined;
		let retries = 0;

		while (!signal.aborted) {
			let chunk: Chunk;
			try {
				chunk = await this.transactions.runSweepWork((connection) =>
					trimChunk(connection, topic, cutoff, exactAt),
				);
			} catch (cause) {
				if (await streamDeleted(this.control, topicStreamKey(topic))) return;
				if (!(cause instanceof WatchError) || retries === CHUNK_RETRIES)
					throw cause;
				retries += 1;
				continue;
			}
			if (chunk.kind === "done") return;

			const recorded = await this.recording((connection) =>
				recordCounts(connection, topic, chunk.intent, chunk.counts),
			);
			for (const gap of recorded) counted(gap);

			exactAt =
				!chunk.exact && chunk.removed === 0
					? chunk.cutoff.toString()
					: undefined;
		}
	}

	/** Trims approximately until a chunk removes nothing, then once exactly, since an approximate trim keeps a message until its node fills. */
	private async trimParking(
		{ subscription, cutoffMs }: ParkingSweep,
		{ signal, expired }: Pick<TopicSweep, "signal" | "expired">,
	): Promise<void> {
		const cutoff = StreamId.parse(`${Math.ceil(cutoffMs)}-0`);
		let trim: ParkingTrim = "approximate";

		while (!signal.aborted) {
			const chunk = await this.transactions.runSweepWork((connection) =>
				trimParkingChunk(connection, subscription, { cutoff, trim }),
			);
			const recorded = await this.recording((connection) =>
				recordExpiry(connection, subscription, chunk),
			);
			for (const expiry of recorded) expired(expiry);

			if (trim === "exact") return;
			trim = chunk.removed === 0 ? "exact" : "approximate";
		}
	}

	/** Uses no transaction, so it runs ahead of the steps that need one and frees memory where the server refuses them. */
	private async trimRedriveStreams(
		steps: PermittedSteps,
		topic: Topic,
		signal: AbortSignal,
	): Promise<void> {
		const groups = await this.control.sMembers(subscriptionIndexKey(topic));
		for (const group of groups) {
			const subscription = subscriptionOfGroup(topic, group);
			if (subscription === undefined) continue;

			const stream = redriveStreamKey(subscription);
			await steps.run(stream, () =>
				this.trimPresent(stream, "nothing", signal),
			);
		}
	}

	private async trimPresent(
		stream: string,
		withoutGroups: "everything" | "nothing",
		signal: AbortSignal,
	): Promise<void> {
		if (await streamDeleted(this.control, stream)) return;

		await trimAcknowledged(this.control, stream, withoutGroups, signal);
	}

	/** An intent older than twice the period belongs to a sweep that died between its trim and its count. Its id carries the server time it was written at. */
	private async settleDeadIntents(
		topic: Topic,
		periodMs: number,
		sweep: Pick<TopicSweep, "signal" | "counted" | "expired">,
	): Promise<void> {
		const now = serverTimeMs(await this.control.time());
		const deadBefore = `(${now - 2 * periodMs}-0`;

		while (!sweep.signal.aborted) {
			const intents = await this.control.xRange(
				sweepIntentKey(topic),
				"-",
				deadBefore,
				{ COUNT: INTENTS_SETTLED },
			);
			for (const intent of intents ?? [])
				await this.settleIntent(topic, intent, sweep);
			if ((intents ?? []).length < INTENTS_SETTLED) return;
		}
	}

	private async settleIntent(
		topic: Topic,
		{ id, message }: SweepIntent,
		{ counted, expired }: Pick<TopicSweep, "counted" | "expired">,
	): Promise<void> {
		const { park } = message;
		if (park === undefined) {
			const settled = await this.recording((connection) =>
				settleTopicIntent(connection, topic, id),
			);
			for (const gap of settled) counted(gap);
			return;
		}

		const settled = await this.recording((connection) =>
			settleParkingIntent(connection, topic, { intent: id, group: park }),
		);
		for (const expiry of settled) expired(expiry);
	}

	/** A write to the intent stream after the watch aborts the section, which then reads the intent again, so another sweep's intent costs no count. */
	private async recording<T>(
		section: (connection: RedisConnection) => Promise<T>,
	): Promise<T> {
		for (let retries = 0; ; retries += 1) {
			try {
				return await this.transactions.runSweepWork(section);
			} catch (cause) {
				if (!(cause instanceof WatchError) || retries === CHUNK_RETRIES)
					throw cause;
			}
		}
	}

	async lost(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		await this.control.hIncrBy(
			gapsKey(subscription.topic),
			field(subscription, resource === "parking" ? "parkedUnknown" : "unknown"),
			1,
		);
	}

	async backlog(topic: Topic): Promise<readonly SubscriptionBacklog[]> {
		const groups = await groupsOf(this.control, topicStreamKey(topic));
		const subscriptions = groups.flatMap(({ name, lag }) => {
			const subscription = subscriptionOfGroup(topic, String(name));
			return subscription === undefined ? [] : [{ subscription, lag }];
		});

		return Promise.all(
			subscriptions.map(async ({ subscription, lag }) => {
				const parked = await this.control.xLen(parkingStreamKey(subscription));
				return typeof lag === "number"
					? { subscription, lag, parked }
					: { subscription, parked };
			}),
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
				parkedExpired: 0,
				parkedUnknown: 0,
			};
			current[cause] = Number(value);
			counts.set(group, current);
		}

		return [...counts].flatMap(([group, count]) => {
			const subscription = subscriptionOfGroup(topic, group);
			return subscription === undefined
				? []
				: [
						{
							subscription,
							totals: totalsOf(count),
							parked: {
								expired: count.parkedExpired,
								unknown: count.parkedUnknown,
							},
						},
					];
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
	if (await streamDeleted(connection, stream)) return { kind: "done" };

	const info = await connection.xInfoStream(stream);
	const first = firstEntry(info);
	if (first === undefined || !first.isBefore(ageCutoff))
		return { kind: "done" };

	const positions = groupPositions(await connection.xInfoGroups(stream));
	const cutoff = chunkCutoff(positions, { first, ageCutoff });
	const exact = exactAt === cutoff.toString();
	const deleted = deletedMark(info);
	const deletedUncounted =
		deleted !== NOTHING_DELETED &&
		deleted !== (await connection.hGet(gapsKey(topic), COUNTED_DELETION));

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
		.xAdd(sweepIntentKey(topic), "*", { trimmed: "topic" })
		.hSet(gapsKey(topic), COUNTED_DELETION, deleted);
	for (const { name } of positions)
		transaction.xPendingRange(
			stream,
			name,
			first.toString(),
			`(${cutoff}`,
			PENDING_LISTED,
		);
	const [groups, removed, after, intent, , ...pendingReplies] =
		await despiteDestroyedGroups(transaction.execTyped());
	// node-redis types a transaction only by the commands chained in one
	// expression, so the XPENDING replies added in the loop are untyped.
	const pending = pendingReplies as unknown as PendingRangeReply[];

	const counts = chunkGaps(topic, {
		positions,
		atTrim: groupPositions(groups),
		pending,
		first,
		cutoff,
		removedUntil: firstEntry(after) ?? ageCutoff,
		removed,
		deletedUncounted,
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

/** What one trim took from each group the chunk read: entries it never delivered, entries it removed while pending, and one gap of unknown size where the pending list came back truncated or a deletion outside flume is still uncounted. */
function chunkGaps(
	topic: Topic,
	trim: {
		readonly positions: readonly GroupPosition[];
		readonly atTrim: readonly GroupPosition[];
		readonly pending: readonly PendingRangeReply[];
		readonly first: StreamId;
		readonly cutoff: StreamId;
		readonly removedUntil: StreamId;
		readonly removed: number;
		readonly deletedUncounted: boolean;
	},
): SweptGap[] {
	const { first, cutoff, removedUntil, removed, deletedUncounted } = trim;
	return trim.positions.flatMap(({ name }, index): SweptGap[] => {
		const subscription = subscriptionOfPosition(topic, name);
		const position = trim.atTrim.find((group) => group.name === name);
		if (subscription === undefined || position === undefined) return [];

		const listed = (trim.pending[index] ?? []).map(({ id }) =>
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
				count:
					truncated(listed, removedUntil) ||
					(deletedUncounted && position.deletedOutside)
						? 1
						: 0,
				bound: "unknown",
			},
		];
		return gaps.filter(({ count }) => count > 0);
	});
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

type PendingRangeReply = readonly { readonly id: unknown }[];

async function recordCounts(
	connection: RedisConnection,
	topic: Topic,
	intent: string,
	counts: readonly SweptGap[],
): Promise<readonly SweptGap[]> {
	await connection.watch(sweepIntentKey(topic));
	if (!(await intentStands(connection, topic, intent))) return [];

	await committed(connection, topic, intent, counts.map(gapIncrement));
	return counts;
}

/** What a sweep writes with each trim and deletes with its count: the group whose parking it trimmed, or none for the topic itself. */
interface SweepIntent {
	readonly id: string;
	readonly message: { readonly park?: string };
}

type ParkingTrim = "approximate" | "exact";

interface ParkingChunk {
	readonly removed: number;
	readonly intent: string;
}

async function trimParkingChunk(
	connection: RedisConnection,
	subscription: SubscriptionAddress,
	{ cutoff, trim }: { readonly cutoff: StreamId; readonly trim: ParkingTrim },
): Promise<ParkingChunk> {
	const [removed, intent] = await connection
		.multi()
		.xTrim(
			parkingStreamKey(subscription),
			"MINID",
			cutoff.toString(),
			trim === "exact"
				? undefined
				: { strategyModifier: "~", LIMIT: CHUNK_ENTRIES },
		)
		.xAdd(sweepIntentKey(subscription.topic), "*", {
			park: groupName(subscription),
		})
		.set(unparkMarkKey(subscription), "", { PX: MARK_TTL_MS })
		.execTyped();
	return { removed: Number(removed), intent: String(intent) };
}

async function recordExpiry(
	connection: RedisConnection,
	subscription: SubscriptionAddress,
	{ removed, intent }: ParkingChunk,
): Promise<readonly ParkedExpiry[]> {
	const { topic } = subscription;
	await connection.watch(sweepIntentKey(topic));
	if (!(await intentStands(connection, topic, intent))) return [];

	const expiries: ParkedExpiry[] =
		removed > 0 ? [{ subscription, count: removed, bound: "exact" }] : [];
	await committed(connection, topic, intent, expiries.map(expiryIncrement));
	return expiries;
}

/** Adds the increments to the totals and removes the intent in one transaction, which a write to the intent stream after the watch aborts. */
async function committed(
	connection: RedisConnection,
	topic: Topic,
	intent: string,
	increments: readonly Increment[],
): Promise<void> {
	const transaction = connection.multi();
	for (const { field, count } of increments)
		transaction.hIncrBy(gapsKey(topic), field, count);
	transaction.xDel(sweepIntentKey(topic), intent);

	await transaction.exec();
}

function gapIncrement(gap: SweptGap): Increment {
	return { field: field(gap.subscription, gapField(gap)), count: gap.count };
}

function expiryIncrement({
	subscription,
	count,
	bound,
}: ParkedExpiry): Increment {
	return {
		field: field(
			subscription,
			bound === "exact" ? "parkedExpired" : "parkedUnknown",
		),
		count,
	};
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

async function settleTopicIntent(
	connection: RedisConnection,
	topic: Topic,
	intent: string,
): Promise<readonly SweptGap[]> {
	await connection.watch(sweepIntentKey(topic));
	if (!(await intentStands(connection, topic, intent))) return [];

	const groups = await groupsOf(connection, topicStreamKey(topic));
	const subscriptions = new Map<string, SubscriptionAddress>();
	for (const { name } of groupPositions(groups)) {
		const subscription = subscriptionOfPosition(topic, name);
		if (subscription !== undefined)
			subscriptions.set(subscription.key(), subscription);
	}
	const counts = [...subscriptions.values()].map((subscription): SweptGap => ({
		subscription,
		cause: "unknown",
		count: 1,
		bound: "unknown",
	}));

	await committed(connection, topic, intent, counts.map(gapIncrement));
	return counts;
}

/** A parking intent names its subscription, whose parking lost an unknown number of expired messages. */
async function settleParkingIntent(
	connection: RedisConnection,
	topic: Topic,
	{ intent, group }: { readonly intent: string; readonly group: string },
): Promise<readonly ParkedExpiry[]> {
	await connection.watch(sweepIntentKey(topic));
	if (!(await intentStands(connection, topic, intent))) return [];

	const subscription = subscriptionOfGroup(topic, group);
	const expiries: ParkedExpiry[] =
		subscription === undefined
			? []
			: [{ subscription, count: 1, bound: "unknown" }];
	await committed(connection, topic, intent, expiries.map(expiryIncrement));
	return expiries;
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

/** The highest id an `XDEL` removed from the stream, which only a later `XDEL` changes, so each value marks a deletion to count once. */
function deletedMark(info: {
	readonly "max-deleted-entry-id"?: unknown;
}): string {
	return String(info["max-deleted-entry-id"] ?? NOTHING_DELETED);
}

function groupPositions(
	groups: readonly {
		readonly name: unknown;
		readonly "last-delivered-id": unknown;
		readonly lag?: unknown;
	}[],
): GroupPosition[] {
	return groups.map((group) => ({
		name: String(group.name),
		lastDelivered: StreamId.parse(String(group["last-delivered-id"])),
		deletedOutside: group.lag === null,
	}));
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

function refusalOf(cause: unknown): unknown {
	if (isErrorCode(cause, "NOPERM"))
		return new SweepRefusedError("permission", cause);
	if (isErrorCode(cause, "OOM")) return new SweepRefusedError("memory", cause);

	return cause;
}
