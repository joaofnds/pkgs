import {
	ParkedExpiry,
	PermittedSteps,
	Topic,
	TopicSweep,
} from "@joaofnds/flume";
import { StreamInfo } from "@nats-io/jetstream";
import { PurgeEnd, purgeParkings, purgeTopic } from "./bounded-purges";
import { Intent } from "./gap-record";
import { GapRecordStore, StoredGapRecord } from "./gap-record-store";
import {
	parkedWith,
	sweptGaps,
	TotalsByConsumer,
	totalsWith,
	unknownExpiries,
} from "./gap-totals";
import { unlessMissing } from "./jetstream-answers";
import { JetStreamSession } from "./jetstream-session";
import { parkingStreamName, topicStreamName } from "./nats-names";
import { PurgeBounds, parkingsWithin, purgeBounds } from "./purge-bounds";
import { purgeGaps } from "./purge-gaps";
import { serverTimeMs } from "./server-time";
import {
	finishedRecently,
	intentMayStillRun,
	SweepClock,
} from "./sweep-timing";

interface SweepState {
	readonly stored: StoredGapRecord;
	readonly info: StreamInfo | undefined;
	readonly now: SweepClock;
}

interface PurgePlan extends PurgeBounds {
	readonly purgesTopic: boolean;
	readonly counts: TotalsByConsumer;
}

/** Each write to the record fails once another sweep has written it, which leaves the topic to that sweep. */
export class RecordedPurge {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly records: GapRecordStore,
	) {}

	/** A sweep that completes a dead one still purges to its own cutoff, however recently the dead one wrote. */
	async run(sweep: TopicSweep, steps: PermittedSteps): Promise<void> {
		const found = await this.sweepState(sweep);
		if (found === undefined) return;

		const { record, writtenAtMs } = found.stored;
		if (record.intent === undefined) {
			if (finishedRecently(record.sweptAtMs ?? writtenAtMs, found.now)) return;

			return this.purgeBelowCutoff(sweep, steps, found);
		}

		if (intentMayStillRun(writtenAtMs, found.now)) return;

		const completion = await this.completeDeadSweep(
			sweep,
			steps,
			found,
			record.intent,
		);
		if (completion === "held") return;

		const completed = await this.sweepState(sweep);
		if (completed === undefined) return;

		if (completed.stored.record.intent !== undefined) return;

		await this.purgeBelowCutoff(sweep, steps, completed);
	}

	/** The server's time comes from the topic stream or else its parking stream, so a topic with neither, like a sweep already aborted, has no state. */
	private async sweepState({
		topic,
		periodMs,
		signal,
	}: TopicSweep): Promise<SweepState | undefined> {
		if (signal.aborted) return undefined;

		const stored = await this.records.read(topic);
		const info = await this.streamInfo(topicStreamName(topic));
		const timed = info ?? (await this.streamInfo(parkingStreamName(topic)));
		if (timed === undefined) return undefined;

		return { stored, info, now: { nowMs: serverTimeMs(timed), periodMs } };
	}

	/** Its counts hold only once every purge has run, so an instance that may not run one of them leaves the intent held for an instance that may. */
	private async completeDeadSweep(
		sweep: TopicSweep,
		steps: PermittedSteps,
		{ stored, info }: SweepState,
		intent: Intent,
	): Promise<"completed" | "held"> {
		const { topic, signal } = sweep;
		const { manager } = this.session();
		const recorded = intent.parkings ?? {};
		const bounds = await purgeBounds(manager, sweep, info);
		if (signal.aborted) return "held";

		if (info !== undefined) {
			const purgeBelow = Math.min(intent.purgeBelow, bounds.purgeBelow);
			const topicPurge = await steps.run(purgeOf(topicStreamName(topic)), () =>
				purgeTopic(manager, topic, { first: bounds.first, purgeBelow }, signal),
			);
			if (topicPurge.status === "refused" || topicPurge.value === "stopped")
				return "held";
		}

		const parkings = parkingsWithin({ recorded, allowed: bounds.parkings });
		const parkingPurge = await steps.run(
			purgeOf(parkingStreamName(topic)),
			() => purgeParkings(manager, topic, parkings, signal),
		);
		if (
			parkingPurge.status === "refused" ||
			parkingPurge.value.end === "stopped"
		)
			return "held";

		const { totals, parked = {} } = stored.record;
		const expiries = unknownExpiries(topic, Object.keys(recorded));

		await this.records.write(topic, stored, {
			totals: totalsWith(totals, intent),
			parked: parkedWith(parked, expiries),
			intent: undefined,
			sweptAtMs: undefined,
		});

		report(sweep, intent.counts, expiries);

		return "completed";
	}

	/** Records an intent before it purges, so a later sweep finishes and counts the purge of one cut short. */
	private async purgeBelowCutoff(
		sweep: TopicSweep,
		steps: PermittedSteps,
		{ stored, info }: SweepState,
	): Promise<void> {
		const { topic, signal } = sweep;
		const { manager } = this.session();
		const plan = await this.plan(sweep, steps, info);
		if (signal.aborted) return;

		if (removesNothing(plan)) {
			if (plan.purgesTopic) await this.recordSwept(topic, stored);

			return;
		}

		const { purgeBelow, counts, parkings } = plan;
		const sequence = await this.records.write(topic, stored, {
			...stored.record,
			intent: { purgeBelow, counts, parkings },
		});

		const topicPurge = await this.purgePlanned(sweep, steps, plan);
		const parkingPurge = await steps.run(
			purgeOf(parkingStreamName(topic)),
			() => purgeParkings(manager, topic, parkings, signal),
		);

		await this.recordPurged(sweep, { ...stored, sequence }, plan, {
			topicPurge,
			expiries:
				parkingPurge.status === "ran" ? parkingPurge.value.expiries : [],
		});
	}

	private async purgePlanned(
		{ topic, signal }: TopicSweep,
		steps: PermittedSteps,
		plan: PurgePlan,
	): Promise<PurgeEnd | "skipped"> {
		if (!plan.purgesTopic) return "skipped";

		const purge = await steps.run(purgeOf(topicStreamName(topic)), () =>
			purgeTopic(this.session().manager, topic, plan, signal),
		);

		return purge.status === "ran" ? purge.value : "skipped";
	}

	private async plan(
		sweep: TopicSweep,
		steps: PermittedSteps,
		info: StreamInfo | undefined,
	): Promise<PurgePlan> {
		const { topic } = sweep;
		const { connection, manager } = this.session();
		const bounds = await purgeBounds(manager, sweep, info);
		const { first } = bounds;
		const parkings = steps.permitted(purgeOf(parkingStreamName(topic)))
			? bounds.parkings
			: {};

		if (info === undefined || !steps.permitted(purgeOf(topicStreamName(topic))))
			return {
				purgesTopic: false,
				first,
				purgeBelow: first,
				counts: {},
				parkings,
			};

		return {
			purgesTopic: true,
			first,
			purgeBelow: bounds.purgeBelow,
			counts: await purgeGaps(connection, topic, bounds),
			parkings,
		};
	}

	/** Leaves the intent of a topic purge that stopped, and keeps the time of the last topic purge when this sweep finished none. */
	private async recordPurged(
		sweep: TopicSweep,
		stored: StoredGapRecord,
		{ purgeBelow, counts }: PurgePlan,
		{
			topicPurge,
			expiries,
		}: {
			readonly topicPurge: PurgeEnd | "skipped";
			readonly expiries: readonly ParkedExpiry[];
		},
	): Promise<void> {
		const { totals, parked = {}, sweptAtMs } = stored.record;
		const taken = topicPurge === "finished" ? counts : {};

		await this.records.write(sweep.topic, stored, {
			totals: totalsWith(totals, { counts: taken }),
			parked: parkedWith(parked, expiries),
			intent:
				topicPurge === "stopped"
					? { purgeBelow, counts, parkings: {} }
					: undefined,
			sweptAtMs:
				topicPurge === "finished"
					? undefined
					: (sweptAtMs ?? stored.writtenAtMs),
		});

		report(sweep, taken, expiries);
	}

	/** The record's own time tells other instances when the topic was last swept, so a sweep with nothing to purge writes it again. */
	private async recordSwept(
		topic: Topic,
		stored: StoredGapRecord,
	): Promise<void> {
		const { totals, parked = {} } = stored.record;

		await this.records.write(topic, stored, {
			totals,
			parked,
			intent: undefined,
			sweptAtMs: undefined,
		});
	}

	private streamInfo(stream: string): Promise<StreamInfo | undefined> {
		return unlessMissing(() => this.session().manager.streams.info(stream));
	}
}

function purgeOf(stream: string): string {
	return `purge ${stream}`;
}

/** A removal outside flume leaves nothing below the cutoff and is still counted, by the purge that moves its consumers past it. */
function removesNothing({
	first,
	purgeBelow,
	parkings,
	counts,
}: PurgePlan): boolean {
	return (
		purgeBelow === first &&
		Object.keys(parkings).length === 0 &&
		Object.values(counts).every((count) => count.unknown === 0)
	);
}

function report(
	{ topic, counted, expired }: TopicSweep,
	counts: TotalsByConsumer,
	expiries: readonly ParkedExpiry[],
): void {
	for (const gap of sweptGaps(topic, counts)) counted(gap);
	for (const expiry of expiries) expired(expiry);
}
