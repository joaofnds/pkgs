import {
	FlumeInstance,
	GapCount,
	GapTotals,
	InstancePosition,
	LostResource,
	ParkedExpiry,
	ParkedExpiryTotals,
	ParkingSweep,
	PermittedSteps,
	PositionObservation,
	pause,
	RetentionSweep,
	SubscriptionAddress,
	SubscriptionBacklog,
	SubscriptionGaps,
	SweepPermissions,
	SweptGap,
	Topic,
	TopicSweep,
	TopologyReadRefusedError,
} from "@joaofnds/flume";
import {
	ConsumerInfo,
	JetStreamManager,
	MsgRequest,
	NextMsgRequest,
	StartTimeMsgRequest,
	StoredMsg,
	StreamInfo,
} from "@nats-io/jetstream";
import { declaredSubscriptions } from "./declared-subscriptions";
import {
	GapRecord,
	gapRecordOf,
	Intent,
	Losses,
	lossRecordOf,
	Totals,
} from "./gap-record";
import {
	isMissing,
	meetsAnotherWrite,
	unlessMissing,
} from "./jetstream-answers";
import { jittered } from "./jittered";
import { listedConsumers } from "./listed-consumers";
import { LossRecordContendedError } from "./loss-record-contended-error";
import {
	consumerName,
	gapRecordSubject,
	instancePositionName,
	lossRecordSubject,
	parkingStreamName,
	parkingSubject,
	parkingSubjects,
	subscriptionOfConsumer,
	subscriptionOfPosition,
	TOPOLOGY_STREAM,
	topicStreamName,
} from "./nats-names";
import { JetStreamSession } from "./nats-topology-store";
import { positionGaps } from "./position-gaps";
import { deniedPermission } from "./publish-failure";
import { ServerTimeMissingError } from "./server-time-missing-error";
import {
	finishedRecently,
	intentMayStillRun,
	SweepClock,
} from "./sweep-timing";

/** The most messages one purge of a topic stream removes. */
const PURGE_STEP = 10_000;

/** The most writes one loss makes to a record other instances keep changing; the sweeper makes the loss again at the topic's next turn. */
const LOSS_RECORD_WRITES = 10;

/** The shortest wait before a loss is written again to a record another instance changed first. */
export const LOSS_RETRY_DELAY_MS = 20;

const NOTHING_EXPIRED: ParkedExpiryTotals = { expired: 0, unknown: 0 };

const NO_GAPS: Totals = {
	neverDelivered: 0,
	removedWhilePending: 0,
	unknown: 0,
};

const NO_RECORD: GapRecord = {
	totals: {},
	parked: undefined,
	intent: undefined,
	sweptAtMs: undefined,
};

interface StoredRecord {
	readonly sequence: number;
	readonly record: GapRecord;
	readonly writtenAtMs: number;
}

/** What a sweep reads of the topic before it decides what to purge. */
interface SweepState {
	readonly stored: StoredRecord;
	readonly info: StreamInfo | undefined;
	readonly now: SweepClock;
}

const NO_LOSSES: Losses = { unknown: 0, parkedUnknown: 0 };

/** The connection of an observation that reads nothing from the server. */
const SERVER_JUDGED = "server-judged";

/**
 * Purges a topic's messages stored before the cutoff, and counts what each
 * subscription lost into the topic's gap record. Then it purges each
 * subscription's parked messages stored before its parking's cutoff, and
 * counts them into its expired parked messages. Every write to the record is
 * a compare-and-set on its last sequence, and a write another sweep beat ends
 * this one, which leaves the topic to that sweep.
 */
export class NatsRetentionSweep implements RetentionSweep {
	private readonly permissions = new SweepPermissions(deniedPermission);

	constructor(
		private readonly session: () => JetStreamSession,
		private readonly instance: Pick<FlumeInstance, "clock" | "random">,
	) {}

	/**
	 * Observes no position, since the server judges them: each broadcast
	 * consumer's `inactive_threshold` is the broadcast threshold, and the
	 * server removes a dead instance's consumer once that threshold passes
	 * with no pull, after the ack wait of any delivery it still held.
	 */
	async observePositions(): Promise<PositionObservation> {
		return { connection: SERVER_JUDGED, positions: [] };
	}

	/** Deleting a consumer the server or another instance removed first, or one on a stream a retire deleted, succeeds. */
	async deleteInstancePosition(position: InstancePosition): Promise<void> {
		const { manager } = this.session();
		try {
			await manager.consumers.delete(
				topicStreamName(position.subscription.topic),
				instancePositionName(position),
			);
		} catch (cause) {
			if (!isMissing(cause)) throw cause;
		}
	}

	/** A refusal for permission that no purge step holds back refuses the whole sweep of the topic. */
	async sweep(sweep: TopicSweep): Promise<void> {
		const steps = this.permissions.steps(sweep.topic);
		try {
			await steps.run(gapRecordSubject(sweep.topic), () =>
				this.purge(sweep, steps),
			);
		} catch (cause) {
			if (meetsAnotherWrite(cause)) return;
			throw cause;
		}

		const refusal = steps.refusal();
		if (refusal !== undefined) throw refusal;
	}

	/** A dead sweep's intent waits for an instance that may run each purge it names, since its counts hold only once those purges have run. */
	private async purge(sweep: TopicSweep, steps: PermittedSteps): Promise<void> {
		let completedDeadSweep = false;
		for (;;) {
			if (sweep.signal.aborted) return;

			const state = await this.sweepState(sweep);
			if (state === undefined) return;

			const { stored, now } = state;
			const { intent } = stored.record;
			if (intent === undefined) {
				const sweptAtMs = stored.record.sweptAtMs ?? stored.writtenAtMs;
				if (!completedDeadSweep && finishedRecently(sweptAtMs, now)) return;

				return this.purgeBelowCutoff(sweep, steps, state);
			}

			if (intentMayStillRun(stored.writtenAtMs, now)) return;
			if (!(await this.completeDeadSweep(sweep, steps, state, intent))) return;

			completedDeadSweep = true;
		}
	}

	/** The topic's record, the topic stream's info while the stream exists, and the server's time, from the topic stream or else its parking stream; none while neither stream exists. */
	private async sweepState({
		topic,
		periodMs,
	}: TopicSweep): Promise<SweepState | undefined> {
		const { manager } = this.session();
		const stored = await this.read(topic);
		const info = await streamInfo(manager, topicStreamName(topic));
		const clock = info ?? (await streamInfo(manager, parkingStreamName(topic)));
		if (clock === undefined) return undefined;

		return { stored, info, now: { nowMs: serverTimeMs(clock), periodMs } };
	}

	/** Runs the purges a dead sweep's intent names and adds its counts, unless a purge it needs is not permitted, which leaves the intent in place. */
	private async completeDeadSweep(
		sweep: TopicSweep,
		steps: PermittedSteps,
		{ stored, info }: SweepState,
		intent: Intent,
	): Promise<boolean> {
		const { topic, counted, expired } = sweep;
		const { manager } = this.session();
		const stream = topicStreamName(topic);
		const parkingStream = parkingStreamName(topic);
		const bounds = await removable(sweep, info, manager);
		const parkings = within({
			recorded: intent.parkings ?? {},
			bounds: bounds.parkings,
		});

		if (info !== undefined) {
			const purged = await steps.run(stream, () =>
				purgedBelow(manager, stream, {
					first: bounds.first,
					purgeBelow: Math.min(intent.purgeBelow, bounds.purgeBelow),
					signal: sweep.signal,
				}),
			);
			if (purged !== "finished") return false;
		}
		if (!steps.permitted(stream)) return false;

		await steps.run(parkingStream, () =>
			purgedParkings(manager, topic, parkings),
		);
		if (!steps.permitted(parkingStream)) return false;

		const { totals, parked = {} } = stored.record;
		const lost = unknownExpiries(topic, intent.parkings ?? {});
		await this.write(topic, stored, {
			totals: added({ totals, counts: intent.counts }),
			parked: parkedAdded(parked, lost),
			intent: undefined,
			sweptAtMs: undefined,
		});
		for (const gap of sweptGaps(topic, intent.counts)) counted(gap);
		for (const expiry of lost) expired(expiry);
		return true;
	}

	/** Records an intent, purges what the cutoffs allow and the permissions let run, then adds what the purges took to the record. A sweep cut short leaves its intent, so a later one finishes its purge and counts it. */
	private async purgeBelowCutoff(
		sweep: TopicSweep,
		steps: PermittedSteps,
		{ stored, info }: SweepState,
	): Promise<void> {
		const { topic, counted, expired } = sweep;
		const { connection, manager } = this.session();
		const stream = topicStreamName(topic);
		const parkingStream = parkingStreamName(topic);
		const { totals, parked = {} } = stored.record;
		const sweptAtMs = stored.record.sweptAtMs ?? stored.writtenAtMs;

		const bounds = await removable(sweep, info, manager);
		const purgesTopic = info !== undefined && steps.permitted(stream);
		const { first } = bounds;
		const purgeBelow = purgesTopic ? bounds.purgeBelow : first;
		const parkings = steps.permitted(parkingStream) ? bounds.parkings : {};
		const counts = purgesTopic
			? await gapCounts(connection, topic, { first, purgeBelow })
			: {};
		if (
			purgeBelow === first &&
			Object.keys(parkings).length === 0 &&
			Object.values(counts).every((count) => count.unknown === 0)
		) {
			if (purgesTopic)
				await this.write(topic, stored, {
					totals,
					parked,
					intent: undefined,
					sweptAtMs: undefined,
				});
			return;
		}

		const sequence = await this.write(topic, stored, {
			...stored.record,
			intent: { purgeBelow, counts, parkings },
		});
		const topicPurge = purgesTopic
			? await steps.run(stream, () =>
					purgedBelow(manager, stream, {
						first,
						purgeBelow,
						signal: sweep.signal,
					}),
				)
			: undefined;
		const purged =
			(await steps.run(parkingStream, () =>
				purgedParkings(manager, topic, parkings),
			)) ?? [];

		const landed = topicPurge === "finished" ? counts : {};
		await this.write(
			topic,
			{ ...stored, sequence },
			{
				totals: added({ totals, counts: landed }),
				parked: parkedAdded(parked, purged),
				intent:
					topicPurge === "stopped"
						? { purgeBelow, counts, parkings: {} }
						: undefined,
				sweptAtMs: topicPurge === "finished" ? undefined : sweptAtMs,
			},
		);
		for (const gap of sweptGaps(topic, landed)) counted(gap);
		for (const expiry of purged) expired(expiry);
	}

	async lost(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		const subject = lossRecordSubject(subscription.topic);
		const consumer = consumerName(subscription);
		for (let attempt = 1; ; attempt += 1) {
			const stored = await this.latest(subject);
			const record = stored === undefined ? {} : lossRecordOf(stored);
			const current = record[consumer] ?? NO_LOSSES;
			const next =
				resource === "parking"
					? { ...current, parkedUnknown: current.parkedUnknown + 1 }
					: { ...current, unknown: current.unknown + 1 };
			try {
				await this.session().client.publish(
					subject,
					JSON.stringify({ ...record, [consumer]: next }),
					{ expect: { lastSubjectSequence: stored?.seq ?? 0 } },
				);
				return;
			} catch (cause) {
				if (!meetsAnotherWrite(cause)) throw cause;
				if (attempt === LOSS_RECORD_WRITES)
					throw new LossRecordContendedError(subject);
			}

			await pause(jittered(LOSS_RETRY_DELAY_MS, this.instance.random), {
				clock: this.instance.clock,
				signals: [],
			});
		}
	}

	/** Looks up each declared subscription's competing consumer by name, so the backlog lists none of the topic's broadcast consumers. */
	async backlog(topic: Topic): Promise<readonly SubscriptionBacklog[]> {
		const { manager } = this.session();
		const parked = await parkedBySubject(manager, topic);
		const backlogs = await Promise.all(
			(await declaredSubscriptions(manager, topic)).map(
				async (subscription) => {
					const consumer = await competingConsumer(manager, subscription);
					if (consumer === undefined) return [];

					return [
						{
							subscription,
							lag: consumer.num_pending,
							parked: parked[parkingSubject(subscription)] ?? 0,
						},
					];
				},
			),
		);
		return backlogs.flat();
	}

	async gaps(topic: Topic): Promise<readonly SubscriptionGaps[]> {
		const { totals, parked = {} } = (await this.read(topic)).record;
		const lossRecord = await this.latest(lossRecordSubject(topic));
		const losses = lossRecord === undefined ? {} : lossRecordOf(lossRecord);
		const consumers = new Set([
			...Object.keys(totals),
			...Object.keys(parked),
			...Object.keys(losses),
		]);

		return [...consumers].flatMap((consumer) => {
			const subscription = subscriptionOfConsumer(topic, consumer);
			if (subscription === undefined) return [];

			const lost = losses[consumer] ?? NO_LOSSES;
			const expired = parked[consumer] ?? NOTHING_EXPIRED;
			return [
				{
					subscription,
					totals: upperBounds(totals[consumer] ?? NO_GAPS, lost),
					parked: {
						...expired,
						unknown: expired.unknown + lost.parkedUnknown,
					},
				},
			];
		});
	}

	private async read(topic: Topic): Promise<StoredRecord> {
		const stored = await this.latest(gapRecordSubject(topic));
		if (stored === undefined)
			return { sequence: 0, record: NO_RECORD, writtenAtMs: 0 };

		return {
			sequence: stored.seq,
			record: gapRecordOf(stored),
			writtenAtMs: stored.time.getTime(),
		};
	}

	private async latest(subject: string): Promise<StoredMsg | undefined> {
		const { manager, state } = this.session();
		if (!state.connected) throw new TopologyReadRefusedError("disconnected");

		return (
			(await manager.streams.getMessage(TOPOLOGY_STREAM, {
				last_by_subj: subject,
			})) ?? undefined
		);
	}

	private async write(
		topic: Topic,
		{ sequence, record }: StoredRecord,
		written: GapRecord,
	): Promise<number> {
		const { seq } = await this.session().client.publish(
			gapRecordSubject(topic),
			JSON.stringify({ ...record, ...written }),
			{ expect: { lastSubjectSequence: sequence } },
		);
		return seq;
	}
}

/**
 * The first sequence of the topic stream, the sequence below which the sweep's
 * cutoff removes its messages, and each parking's sequence below which its
 * cutoff removes parked messages. No record written to the topic makes a
 * sweep remove past these.
 */
async function removable(
	{ topic, cutoffMs, parkings }: TopicSweep,
	info: StreamInfo | undefined,
	manager: JetStreamManager,
): Promise<{
	first: number;
	purgeBelow: number;
	parkings: Record<string, number>;
}> {
	const sequences = await parkingSequences(manager, topic, parkings);
	if (info === undefined)
		return { first: 0, purgeBelow: 0, parkings: sequences };

	const first = info.state.first_seq;
	const below =
		(await sequenceAt(manager, info.config.name, cutoffMs)) ??
		info.state.last_seq + 1;
	return { first, purgeBelow: Math.max(first, below), parkings: sequences };
}

/** What purging the stream below `purgeBelow` takes from each subscription that has not read it, summed over each instance's position of a broadcast subscription, and each removal outside flume it has yet to count. */
async function gapCounts(
	connection: JetStreamSession["connection"],
	topic: Topic,
	bounds: { first: number; purgeBelow: number },
): Promise<Record<string, Totals>> {
	let counts: Record<string, Totals> = {};
	for (const consumer of await listedConsumers(
		connection,
		topicStreamName(topic),
	)) {
		const subscription = subscriptionOfPosition(topic, consumer.name);
		if (subscription === undefined) continue;

		const position = positionOf(consumer);
		counts = added({
			totals: counts,
			counts: {
				[consumerName(subscription)]: {
					...positionGaps(position, bounds),
					unknown: removedOutside(position, bounds.first) ? 1 : 0,
				},
			},
		});
	}
	return counts;
}

/** Each parking sequence `recorded` names, lowered to the one `bounds` allows, and none `bounds` lacks. */
function within({
	recorded,
	bounds,
}: {
	readonly recorded: Readonly<Record<string, number>>;
	readonly bounds: Readonly<Record<string, number>>;
}): Record<string, number> {
	const kept: Record<string, number> = {};
	for (const [consumer, seq] of Object.entries(recorded)) {
		const bound = bounds[consumer];
		if (bound !== undefined) kept[consumer] = Math.min(seq, bound);
	}
	return kept;
}

/** The subscription's competing consumer, none when the subscription is broadcast or its consumer or stream is gone. */
function competingConsumer(
	manager: JetStreamManager,
	subscription: SubscriptionAddress,
): Promise<ConsumerInfo | undefined> {
	return unlessMissing(() =>
		manager.consumers.info(
			topicStreamName(subscription.topic),
			consumerName(subscription),
		),
	);
}

/** How many messages the topic's parking holds on each subscription's subject, none while it has no parking. */
async function parkedBySubject(
	manager: JetStreamManager,
	topic: Topic,
): Promise<Readonly<Record<string, number>>> {
	const parking = await unlessMissing(() =>
		manager.streams.info(parkingStreamName(topic), {
			subjects_filter: parkingSubjects(topic),
		}),
	);
	return parking?.state.subjects ?? {};
}

function streamInfo(
	manager: JetStreamManager,
	stream: string,
): Promise<StreamInfo | undefined> {
	return unlessMissing(() => manager.streams.info(stream));
}

function serverTimeMs(info: StreamInfo): number {
	if (info.ts === undefined) throw new ServerTimeMissingError(info.config.name);
	return Date.parse(info.ts);
}

/**
 * Purges the stream below `purgeBelow` in steps of at most `PURGE_STEP`
 * messages, from its first sequence. It purges at least once, since a purge
 * that removes nothing still moves each consumer's delivered sequence up to
 * the first message, so a removal outside flume is counted once. Stops
 * before the next step once the signal aborts.
 */
async function purgedBelow(
	manager: JetStreamManager,
	stream: string,
	{
		first,
		purgeBelow,
		signal,
	}: { first: number; purgeBelow: number; signal: AbortSignal },
): Promise<"finished" | "stopped"> {
	let below = first;
	do {
		if (signal.aborted) return "stopped";

		below = Math.min(below + PURGE_STEP, Math.max(first, purgeBelow));
		await manager.streams.purge(stream, { seq: below });
	} while (below < purgeBelow);
	return "finished";
}

/**
 * Each subscription's parking sequence, the first the parking stream stored at
 * or after its cutoff, for each parking that holds anything below it. A purge
 * filtered to the subscription's subject below that sequence removes exactly
 * its messages stored before the cutoff.
 */
async function parkingSequences(
	manager: JetStreamManager,
	topic: Topic,
	parkings: readonly ParkingSweep[],
): Promise<Record<string, number>> {
	const info = await streamInfo(manager, parkingStreamName(topic));
	if (info === undefined) return {};

	const sequences: Record<string, number> = {};
	for (const { subscription, cutoffMs } of parkings) {
		const below =
			(await sequenceAt(manager, info.config.name, cutoffMs)) ??
			info.state.last_seq + 1;
		const firstParked = await firstOn(manager, {
			stream: info.config.name,
			subject: parkingSubject(subscription),
			from: info.state.first_seq,
		});
		if (firstParked !== undefined && firstParked < below)
			sequences[consumerName(subscription)] = below;
	}
	return sequences;
}

/** Purges each subscription's parking subject below its parking sequence, and returns what each purge removed. */
async function purgedParkings(
	manager: JetStreamManager,
	topic: Topic,
	parkings: Readonly<Record<string, number>>,
): Promise<ParkedExpiry[]> {
	const expiries: ParkedExpiry[] = [];
	for (const [consumer, seq] of Object.entries(parkings)) {
		const subscription = subscriptionOfConsumer(topic, consumer);
		if (subscription === undefined) continue;

		const { purged } = await manager.streams.purge(parkingStreamName(topic), {
			filter: parkingSubject(subscription),
			seq,
		});
		if (purged > 0)
			expiries.push({ subscription, count: purged, bound: "exact" });
	}
	return expiries;
}

/** A dead sweep's purge replies are gone, so each parking it recorded lost an unknown number of expired messages. */
function unknownExpiries(
	topic: Topic,
	parkings: Readonly<Record<string, number>>,
): ParkedExpiry[] {
	return Object.keys(parkings).flatMap((consumer): ParkedExpiry[] => {
		const subscription = subscriptionOfConsumer(topic, consumer);
		return subscription === undefined
			? []
			: [{ subscription, count: 1, bound: "unknown" }];
	});
}

function parkedAdded(
	parked: Readonly<Record<string, ParkedExpiryTotals>>,
	expiries: readonly ParkedExpiry[],
): Record<string, ParkedExpiryTotals> {
	const sum: Record<string, ParkedExpiryTotals> = { ...parked };
	for (const { subscription, count, bound } of expiries) {
		const consumer = consumerName(subscription);
		const current = sum[consumer] ?? NOTHING_EXPIRED;
		sum[consumer] =
			bound === "exact"
				? { ...current, expired: current.expired + count }
				: { ...current, unknown: current.unknown + count };
	}
	return sum;
}

/** The sequence of the first message on `subject` at or after `from`, which the stream leader answers. */
async function firstOn(
	manager: JetStreamManager,
	{
		stream,
		subject,
		from,
	}: {
		readonly stream: string;
		readonly subject: string;
		readonly from: number;
	},
): Promise<number | undefined> {
	const query: NextMsgRequest = { seq: from, next_by_subj: subject };
	// The stream get takes `next_by_subj`, though @nats-io/jetstream types its
	// query as `seq` or `last_by_subj`.
	const message = await manager.streams.getMessage(
		stream,
		query as unknown as MsgRequest,
	);
	return message?.seq;
}

async function sequenceAt(
	manager: JetStreamManager,
	stream: string,
	cutoffMs: number,
): Promise<number | undefined> {
	const query: StartTimeMsgRequest = {
		start_time: new Date(Math.floor(cutoffMs)),
	};
	// The stream get, which the stream leader answers, takes `start_time`,
	// though @nats-io/jetstream types its query as `seq` or `last_by_subj`.
	const message = await manager.streams.getMessage(
		stream,
		query as unknown as MsgRequest,
	);
	return message?.seq;
}

/** A purge moves each consumer's delivered sequence past what it removes, and a server limit does not, so a first sequence above the next one to deliver means a limit set outside flume removed messages the consumer had yet to receive. */
function removedOutside(
	{ delivered }: { readonly delivered: number },
	first: number,
): boolean {
	return first > delivered + 1;
}

function positionOf(consumer: ConsumerInfo) {
	return {
		delivered: consumer.delivered.stream_seq,
		ackFloor: consumer.ack_floor.stream_seq,
		pending: consumer.num_ack_pending,
	};
}

function added({
	totals,
	counts,
}: {
	readonly totals: Readonly<Record<string, Totals>>;
	readonly counts: Readonly<Record<string, Totals>>;
}): Record<string, Totals> {
	const sum: Record<string, Totals> = { ...totals };
	for (const [consumer, count] of Object.entries(counts)) {
		if (count.neverDelivered + count.removedWhilePending + count.unknown === 0)
			continue;
		const current = sum[consumer];
		sum[consumer] = {
			...current,
			neverDelivered: (current?.neverDelivered ?? 0) + count.neverDelivered,
			removedWhilePending:
				(current?.removedWhilePending ?? 0) + count.removedWhilePending,
			unknown: (current?.unknown ?? 0) + count.unknown,
		};
	}
	return sum;
}

/** What a write of the counts adds to each subscription's totals, each an upper bound as `upperBounds` says. */
function sweptGaps(
	topic: Topic,
	counts: Readonly<Record<string, Totals>>,
): SweptGap[] {
	return Object.entries(counts).flatMap(([consumer, count]) => {
		const subscription = subscriptionOfConsumer(topic, consumer);
		if (subscription === undefined) return [];

		const gaps: SweptGap[] = [
			{
				subscription,
				cause: "never-delivered",
				count: count.neverDelivered,
				bound: "atMost",
			},
			{
				subscription,
				cause: "removed-while-pending",
				count: count.removedWhilePending,
				bound: "atMost",
			},
			{
				subscription,
				cause: "unknown",
				count: count.unknown,
				bound: "unknown",
			},
		];
		return gaps.filter((gap) => gap.count > 0);
	});
}

/** The counts read each consumer's position apart from the purge, so each one is an upper bound. */
function upperBounds(totals: Totals, lost: Losses): GapTotals {
	return {
		neverDelivered: atMost(totals.neverDelivered),
		removedWhilePending: atMost(totals.removedWhilePending),
		unknown: totals.unknown + lost.unknown,
	};
}

function atMost(count: number): GapCount {
	return { count, bound: count === 0 ? "exact" : "atMost" };
}
