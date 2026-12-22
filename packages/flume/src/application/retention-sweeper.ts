import { broadcastThresholdMs } from "../domain/broadcast-threshold";
import { DeliveryMode } from "../domain/delivery-mode";
import { InvalidRecordEntryError } from "../domain/invalid-record-entry-error";
import { SubscriptionAddress } from "../domain/subscription-address";
import { sweepPeriodMs } from "../domain/sweep-period";
import { Topic } from "../domain/topic";
import {
	TopicSettings,
	TopologyEntry,
	TopologyEntryKind,
} from "../domain/topology-entry";
import { UnsupportedRecordVersionError } from "../domain/unsupported-record-version-error";
import { InFlightWork } from "../mechanism/in-flight-work";
import { CancelTimer, Clock } from "../ports/clock";
import { Random } from "../ports/random";
import {
	LostResource,
	ParkedExpiry,
	ParkingSweep,
	RetentionSweep,
	SubscriptionBacklog,
	SubscriptionGaps,
	SweptGap,
} from "../ports/retention-sweep";
import { TopologyStore } from "../ports/topology-store";
import { DeadPositions } from "./dead-positions";
import { ServerClock } from "./server-clock";

const SHORTEST_PERIOD_SHARE = 0.8;

export interface RetentionSweeperOptions {
	/** The instance that sweeps, whose own broadcast positions it never judges. */
	readonly instanceId: string;
	readonly store: RetentionSweep;
	readonly clock: Clock;
	readonly random: Random;
	readonly serverClock: ServerClock;
	readonly topology: Pick<
		TopologyStore,
		"listSubscriptions" | "readEntry" | "deletePosition" | "deleteTopic"
	>;
	readonly failed: (topic: Topic, cause: unknown) => void;
	readonly counted: (gap: SweptGap) => void;
	readonly expired: (expiry: ParkedExpiry) => void;
}

interface Loss {
	readonly subscription: SubscriptionAddress;
	readonly resource: LostResource;
}

/** One scheduled sweep of a topic, bounded by its period. */
interface SweepTurn {
	readonly topic: Topic;
	readonly retention: TopicSettings;
	readonly periodMs: number;
	readonly signal: AbortSignal;
}

/** Sweeps each topic the instance uses once a period, drawn per sweep so instances drift apart. */
export class RetentionSweeper {
	private readonly topics = new Map<string, Topic>();
	private readonly retentions = new Map<string, TopicSettings>();
	private readonly turns = new Map<string, CancelTimer>();
	private readonly totals = new Map<string, readonly SubscriptionGaps[]>();
	private readonly backlogs = new Map<string, readonly SubscriptionBacklog[]>();
	private readonly inFlight = new InFlightWork();
	private readonly unrecordedLosses = new Map<string, Loss[]>();
	private readonly deadPositions = new DeadPositions();
	private running = false;
	private readonly stopping = new AbortController();

	constructor(private readonly options: RetentionSweeperOptions) {}

	track(topic: Topic): void {
		this.topics.set(topic.key(), topic);
		this.begin(topic.key());
	}

	/** Takes each topic's retention as its record entry holds it. */
	govern(retentions: ReadonlyMap<string, TopicSettings>): void {
		for (const [key, retention] of retentions) {
			this.retentions.set(key, retention);
			this.begin(key);
		}
	}

	start(): void {
		this.running = true;
		for (const key of this.topics.keys()) this.begin(key);
	}

	stop(): void {
		this.running = false;
		this.stopping.abort();
		for (const cancel of this.turns.values()) cancel();
		this.turns.clear();
	}

	/** Waits for the sweeps and loss records in progress to end, so the broker closes under none of them, and rejects with `signal`'s reason when it aborts first. */
	drained(signal: AbortSignal): Promise<void> {
		return this.inFlight.drained(signal);
	}

	gaps(): readonly SubscriptionGaps[] {
		return [...this.totals.values()].flat();
	}

	backlog(): readonly SubscriptionBacklog[] {
		return [...this.backlogs.values()].flat();
	}

	/** Records what a subscription lost with a resource deleted outside flume as a count of unknown size, and reports it once it lands. A record that fails is made again at the topic's next turn. */
	lost(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		return this.inFlight.track(this.recordLoss(subscription, resource));
	}

	private async recordLoss(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		const topic = subscription.topic;
		const loss = { subscription, resource };
		try {
			await this.options.store.lost(subscription, resource);
		} catch (cause) {
			this.pendingLosses(topic).push(loss);
			this.failed(topic, cause);
			return;
		}

		this.reportLoss(loss);
		await this.readTotals(topic);
	}

	private async recordPendingLosses(topic: Topic): Promise<void> {
		const pending = this.pendingLosses(topic);
		for (const loss of [...pending]) {
			try {
				await this.options.store.lost(loss.subscription, loss.resource);
			} catch (cause) {
				this.failed(topic, cause);
				return;
			}

			pending.splice(pending.indexOf(loss), 1);
			this.reportLoss(loss);
		}
	}

	private pendingLosses(topic: Topic): Loss[] {
		const pending = this.unrecordedLosses.get(topic.key()) ?? [];
		this.unrecordedLosses.set(topic.key(), pending);
		return pending;
	}

	private reportLoss({ subscription, resource }: Loss): void {
		if (resource === "parking")
			this.options.expired({ subscription, count: 1, bound: "unknown" });
		else
			this.options.counted({
				subscription,
				cause: "unknown",
				count: 1,
				bound: "unknown",
			});
	}

	private async readTotals(topic: Topic): Promise<void> {
		try {
			this.totals.set(topic.key(), await this.options.store.gaps(topic));
			this.backlogs.set(topic.key(), await this.options.store.backlog(topic));
		} catch (cause) {
			this.failed(topic, cause);
		}
	}

	/** Starts a topic's turns once the sweeper runs and knows both the topic and its retention, and reads the totals the broker already holds rather than show none until the first turn. */
	private begin(key: string): void {
		const topic = this.topics.get(key);
		if (!this.running || this.turns.has(key)) return;
		if (topic === undefined || !this.retentions.has(key)) return;

		this.schedule(key);
		void this.inFlight.track(this.readTotals(topic));
	}

	private schedule(key: string): void {
		const retention = this.retentions.get(key);
		if (!this.running || retention === undefined) return;

		const share =
			SHORTEST_PERIOD_SHARE +
			(1 - SHORTEST_PERIOD_SHARE) * this.options.random.fraction();
		const delayMs = Math.ceil(sweepPeriodMs(retention.maxAgeMs) * share);
		this.turns.set(
			key,
			this.options.clock.after(delayMs, () => {
				void this.inFlight.track(this.turn(key));
			}),
		);
	}

	private async turn(key: string): Promise<void> {
		const topic = this.topics.get(key);
		const retention = this.retentions.get(key);
		if (topic === undefined || retention === undefined) return;

		const periodMs = sweepPeriodMs(retention.maxAgeMs);
		const period = new AbortController();
		const cancel = this.options.clock.after(periodMs, () => period.abort());
		try {
			await this.sweep({
				topic,
				retention,
				periodMs,
				signal: AbortSignal.any([period.signal, this.stopping.signal]),
			});
		} finally {
			cancel();
		}

		this.turns.delete(key);
		this.schedule(key);
	}

	private async sweep(turn: SweepTurn): Promise<void> {
		const { topic } = turn;
		await this.recordPendingLosses(topic);
		try {
			await this.clean(turn);
		} catch (cause) {
			this.failed(topic, cause);
		}

		await this.readTotals(topic);
	}

	/** Deletes what a retire left of the topic, or each retired subscription's position, before it removes what retention no longer keeps. A topic whose entry this version cannot read is left whole to an instance that can. */
	private async clean(turn: SweepTurn): Promise<void> {
		const { topic } = turn;
		const { topology } = this.options;
		const stored = await topology.readEntry({ kind: "topic", topic });
		if (stored.kind === "present") {
			const entry = decoded(stored.bytes, "topic");
			if (entry === undefined) return;

			if (entry.state === "retired") {
				for (const subscription of await topology.listSubscriptions(topic))
					await topology.deletePosition(subscription);
				await topology.deleteTopic(topic);
				return;
			}
		}

		const listed = await this.listed(topic);
		for (const { subscription, entry } of listed)
			if (entry?.state === "retired")
				await this.deletePosition(topic, subscription);

		await this.removeDeadPositions(topic, listed);
		await this.remove(turn, listed);
	}

	/** Observes the topic's broadcast positions, and deletes each one two observations a threshold apart show dead. */
	private async removeDeadPositions(
		topic: Topic,
		listed: readonly ListedSubscription[],
	): Promise<void> {
		const { store, clock, instanceId } = this.options;
		const thresholds = broadcastThresholds(listed);
		try {
			const atMs = clock.monotonicNow();
			const observation = await store.observePositions(topic);
			const dead = this.deadPositions.judge(
				topic,
				observation,
				atMs,
				(position) =>
					position.instanceId === instanceId
						? undefined
						: thresholds.get(position.subscription.key()),
			);
			for (const position of dead) {
				await store.deleteInstancePosition(position);
				this.deadPositions.deleted(topic, position);
			}
		} catch (cause) {
			this.failed(topic, cause);
		}
	}

	private async deletePosition(
		topic: Topic,
		subscription: SubscriptionAddress,
	): Promise<void> {
		try {
			await this.options.topology.deletePosition(subscription);
		} catch (cause) {
			this.failed(topic, cause);
		}
	}

	private async remove(
		{ topic, retention: { strategy, maxAgeMs }, periodMs, signal }: SweepTurn,
		listed: readonly ListedSubscription[],
	): Promise<void> {
		const { store, serverClock, counted, expired } = this.options;
		try {
			await serverClock.sample();
			const nowMs = serverClock.nowMs();
			await store.sweep({
				topic,
				strategy,
				cutoffMs: nowMs - maxAgeMs,
				periodMs,
				signal,
				counted,
				parkings: parkings(listed, nowMs),
				expired,
			});
		} catch (cause) {
			this.failed(topic, cause);
		}
	}

	/** Each subscription the topic's index lists, with its entry where this version can read one. */
	private async listed(topic: Topic): Promise<readonly ListedSubscription[]> {
		const { topology } = this.options;
		const listed: ListedSubscription[] = [];

		for (const subscription of await topology.listSubscriptions(topic)) {
			const stored = await topology.readEntry({
				kind: "subscription",
				subscription,
			});
			const entry =
				stored.kind === "present"
					? decoded(stored.bytes, "subscription")
					: undefined;
			listed.push({ subscription, entry });
		}

		return listed;
	}

	private failed(topic: Topic, cause: unknown): void {
		if (!this.stopping.signal.aborted) this.options.failed(topic, cause);
	}
}

interface ListedSubscription {
	readonly subscription: SubscriptionAddress;
	readonly entry?: TopologyEntry;
}

/** An entry this version cannot read is left to an instance that can, so it holds back no other part of the sweep. */
function decoded(
	bytes: Uint8Array,
	kind: TopologyEntryKind,
): TopologyEntry | undefined {
	try {
		return TopologyEntry.decode(bytes, kind);
	} catch (cause) {
		if (
			cause instanceof InvalidRecordEntryError ||
			cause instanceof UnsupportedRecordVersionError
		)
			return undefined;
		throw cause;
	}
}

/** Each listed subscription whose active entry says it parks, with its recorded parking age before `nowMs`. */
function parkings(
	listed: readonly ListedSubscription[],
	nowMs: number,
): readonly ParkingSweep[] {
	const parkings: ParkingSweep[] = [];

	for (const { subscription, entry } of listed) {
		const parkingAgeMs = entry === undefined ? undefined : parkingAgeOf(entry);
		if (parkingAgeMs !== undefined)
			parkings.push({ subscription, cutoffMs: nowMs - parkingAgeMs });
	}

	return parkings;
}

/** The broadcast threshold of each listed subscription whose active entry says it broadcasts, by subscription key. */
function broadcastThresholds(
	listed: readonly ListedSubscription[],
): ReadonlyMap<string, number> {
	const thresholds = new Map<string, number>();

	for (const { subscription, entry } of listed) {
		if (entry === undefined || entry.state === "retired") continue;
		const { settings } = entry;
		if ("delivery" in settings && settings.delivery === DeliveryMode.Broadcast)
			thresholds.set(
				subscription.key(),
				broadcastThresholdMs(settings.leaseMs),
			);
	}

	return thresholds;
}

function parkingAgeOf(entry: TopologyEntry): number | undefined {
	const { settings } = entry;
	if (entry.state === "retired" || !("parkingAgeMs" in settings))
		return undefined;
	if (settings.delivery === DeliveryMode.Broadcast) return undefined;

	return settings.parkingAgeMs;
}
