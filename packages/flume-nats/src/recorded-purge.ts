import { Topic } from "@joaofnds/flume";
import {
	ParkedExpiry,
	PermittedSteps,
	TopicSweep,
} from "@joaofnds/flume/adapter";
import { StreamInfo } from "@nats-io/jetstream";

import {
	ParkingPurge,
	PurgeEnd,
	purgeParkings,
	purgeTopic,
} from "./bounded-purges";
import { Intent } from "./gap-record";
import { GapRecordStore, StoredGapRecord } from "./gap-record-store";
import {
	parkedWith,
	sweptGaps,
	TotalsByConsumer,
	totalsWith,
	unknownExpiries,
} from "./gap-totals";
import { maybeMissing } from "./jetstream-answers";
import { JetStreamSession } from "./jetstream-session";
import { parkingStreamName, topicStreamName } from "./nats-names";
import {
	ParkingBounds,
	parkingsWithin,
	PurgeBounds,
	purgeBounds,
} from "./purge-bounds";
import { purgeGaps } from "./purge-gaps";
import { serverTimeMs } from "./server-time";
import { finishedRecently, intentMayStillRun, SweepTime } from "./sweep-timing";

interface SweepState {
	readonly stored: StoredGapRecord;
	readonly info: StreamInfo | undefined;
	readonly now: SweepTime;
}

interface PurgePlan extends PurgeBounds {
	readonly purgesTopic: boolean;
	readonly counts: TotalsByConsumer;
}

export class RecordedPurge {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly records: GapRecordStore,
	) {}

	async run(sweep: TopicSweep, steps: PermittedSteps): Promise<void> {
		if (sweep.signal.aborted) return;

		const found = await this.maybeSweepState(sweep);
		if (found === undefined) return;

		const { record, writtenAtMs } = found.stored;
		if (record.intent === undefined) {
			if (finishedRecently(record.topicSweptAtMs ?? writtenAtMs, found.now)) {
				return;
			}

			return this.purgeBelowCutoff(sweep, steps, found);
		}

		if (intentMayStillRun(writtenAtMs, found.now)) return;

		const completion = await this.completeDeadSweep(
			sweep,
			steps,
			found,
			record.intent,
		);
		if (completion === "held" || sweep.signal.aborted) return;

		const completed = await this.maybeSweepState(sweep);
		if (completed === undefined) return;

		if (completed.stored.record.intent !== undefined) return;

		await this.purgeBelowCutoff(sweep, steps, completed);
	}

	private async maybeSweepState({
		topic,
		periodMs,
	}: TopicSweep): Promise<SweepState | undefined> {
		const stored = await this.records.read(topic);
		const info = await this.maybeStreamInfo(topicStreamName(topic));
		let timed = info;
		if (timed === undefined) {
			timed = await this.maybeStreamInfo(parkingStreamName(topic));
		}

		if (timed === undefined) return undefined;

		return { stored, info, now: { nowMs: serverTimeMs(timed), periodMs } };
	}

	private async completeDeadSweep(
		sweep: TopicSweep,
		steps: PermittedSteps,
		{ stored, info }: SweepState,
		intent: Intent,
	): Promise<"completed" | "held"> {
		const { topic, signal } = sweep;
		const session = this.session();
		const recorded = intent.parkings;
		const bounds = await purgeBounds(session.manager, sweep, info);
		if (signal.aborted) return "held";

		if (info !== undefined) {
			const purgeBelow = Math.min(intent.purgeBelow, bounds.purgeBelow);
			const topicPurge = await steps.run(purgeOf(topicStreamName(topic)), () =>
				purgeTopic(session.manager, topic, { ...bounds, purgeBelow }, signal),
			);
			if (topicPurge.status === "refused" || topicPurge.value === "stopped") {
				return "held";
			}
		}

		const parkings = parkingsWithin({ recorded, allowed: bounds.parkings });
		const parkingPurge = await this.purgeParkings(sweep, steps, parkings);
		if (parkingPurge.end === "stopped") return "held";

		const { totals, parked } = stored.record;
		const expiries = unknownExpiries(topic, Object.keys(recorded));

		await this.records.write(topic, stored, {
			totals: totalsWith(totals, intent),
			parked: parkedWith(parked, expiries),
			intent: undefined,
			topicSweptAtMs: undefined,
		});

		report(sweep, intent.counts, expiries);

		return "completed";
	}

	private async purgeBelowCutoff(
		sweep: TopicSweep,
		steps: PermittedSteps,
		{ stored, info }: SweepState,
	): Promise<void> {
		const { topic, signal } = sweep;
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
		const purged = await this.purgeParkings(sweep, steps, parkings);

		await this.recordPurged(sweep, { ...stored, sequence }, plan, {
			topicPurge,
			expiries: purged.expiries,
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

	private async purgeParkings(
		{ topic, signal }: TopicSweep,
		steps: PermittedSteps,
		parkings: ParkingBounds,
	): Promise<ParkingPurge> {
		if (Object.keys(parkings).length === 0) {
			return { end: "finished", expiries: [] };
		}

		const purge = await steps.run(purgeOf(parkingStreamName(topic)), () =>
			purgeParkings(this.session().manager, topic, parkings, signal),
		);

		return purge.status === "ran"
			? purge.value
			: { end: "stopped", expiries: [] };
	}

	private async plan(
		sweep: TopicSweep,
		steps: PermittedSteps,
		info: StreamInfo | undefined,
	): Promise<PurgePlan> {
		const { connection, manager } = this.session();
		const bounds = await purgeBounds(manager, sweep, info);
		const parkings = steps.permitted(purgeOf(parkingStreamName(sweep.topic)))
			? bounds.parkings
			: {};

		if (
			info === undefined ||
			!steps.permitted(purgeOf(topicStreamName(sweep.topic)))
		) {
			return {
				...bounds,
				purgesTopic: false,
				purgeBelow: bounds.first,
				counts: {},
				parkings,
			};
		}

		return {
			...bounds,
			purgesTopic: true,
			counts: await purgeGaps(connection, sweep.topic, bounds),
			parkings,
		};
	}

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
		const { totals, parked, topicSweptAtMs } = stored.record;
		const taken = topicPurge === "finished" ? counts : {};

		await this.records.write(sweep.topic, stored, {
			totals: totalsWith(totals, { counts: taken }),
			parked: parkedWith(parked, expiries),
			intent:
				topicPurge === "stopped"
					? { purgeBelow, counts, parkings: {} }
					: undefined,
			topicSweptAtMs:
				topicPurge === "finished"
					? undefined
					: (topicSweptAtMs ?? stored.writtenAtMs),
		});

		report(sweep, taken, expiries);
	}

	private async recordSwept(
		topic: Topic,
		stored: StoredGapRecord,
	): Promise<void> {
		const { totals, parked } = stored.record;
		await this.records.write(topic, stored, {
			totals,
			parked,
			intent: undefined,
			topicSweptAtMs: undefined,
		});
	}

	private maybeStreamInfo(stream: string): Promise<StreamInfo | undefined> {
		return maybeMissing(() => this.session().manager.streams.info(stream));
	}
}

function purgeOf(stream: string): string {
	return `purge ${stream}`;
}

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
