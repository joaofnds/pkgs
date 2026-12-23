import { broadcastThresholdMs } from "../domain/broadcast-threshold";
import { DeliveryMode } from "../domain/delivery-mode";
import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { TopicSettings, TopologyEntry } from "../domain/topology-entry";
import { Clock } from "../ports/clock";
import {
	ParkedExpiry,
	ParkingSweep,
	RetentionSweep,
	SweptGap,
} from "../ports/retention-sweep";
import { TopologyStore } from "../ports/topology-store";
import { DeadPositions } from "./dead-positions";
import { readableEntry } from "./readable-entry";
import { ServerClock } from "./server-clock";
import { TopologyRecord } from "./topology-record";

export interface TopicCleanupOptions {
	/** The instance that cleans, whose own broadcast positions it never judges. */
	readonly instanceId: string;
	readonly store: RetentionSweep;
	readonly clock: Clock;
	readonly serverClock: ServerClock;
	readonly topology: TopologyStore;
	readonly failed: (topic: Topic, cause: unknown) => void;
	readonly counted: (gap: SweptGap) => void;
	readonly expired: (expiry: ParkedExpiry) => void;
}

export interface SweepTurn {
	readonly topic: Topic;
	readonly retention: TopicSettings;
	readonly periodMs: number;
	readonly signal: AbortSignal;
}

interface ListedSubscription {
	readonly subscription: SubscriptionAddress;
	readonly entry?: TopologyEntry;
}

/** Deletes from the broker what a topic no longer needs: what a retire left, the positions of dead instances, and what retention no longer keeps. */
export class TopicCleanup {
	private readonly record: TopologyRecord;
	private readonly deadPositions = new DeadPositions();

	constructor(private readonly options: TopicCleanupOptions) {
		this.record = new TopologyRecord(options.topology);
	}

	/** Cleans the topic once. A topic whose entry this version cannot read is left whole to an instance that can. */
	async clean(turn: SweepTurn): Promise<void> {
		const { topic } = turn;
		const stored = await this.options.topology.readEntry({
			kind: "topic",
			topic,
		});
		if (stored.kind === "present") {
			const entry = readableEntry(stored.bytes, "topic");
			if (entry === undefined) return;

			if (entry.state === "retired") return this.deleteRetired(topic);
		}

		const listed = await this.listed(topic);

		for (const { subscription, entry } of listed)
			if (entry?.state === "retired")
				await this.deletePosition(topic, subscription);

		await this.removeDeadPositions(topic, listed);
		await this.removeExpired(turn, listed);
	}

	private async deleteRetired(topic: Topic): Promise<void> {
		const { topology } = this.options;

		for (const subscription of await topology.listSubscriptions(topic))
			await topology.deletePosition(subscription);
		await topology.deleteTopic(topic);
	}

	/** Each subscription the topic's index lists, with its entry where this version can read one. */
	private async listed(topic: Topic): Promise<readonly ListedSubscription[]> {
		const listed: ListedSubscription[] = [];

		for (const subscription of await this.options.topology.listSubscriptions(
			topic,
		)) {
			const entry = await this.record.readable({
				kind: "subscription",
				subscription,
			});

			listed.push({ subscription, entry });
		}

		return listed;
	}

	private async deletePosition(
		topic: Topic,
		subscription: SubscriptionAddress,
	): Promise<void> {
		try {
			await this.options.topology.deletePosition(subscription);
		} catch (cause) {
			this.options.failed(topic, cause);
		}
	}

	/** Observes the topic's broadcast positions, and deletes each one two observations a threshold apart show dead. */
	private async removeDeadPositions(
		topic: Topic,
		listed: readonly ListedSubscription[],
	): Promise<void> {
		const { store, clock, instanceId, failed } = this.options;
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
			failed(topic, cause);
		}
	}

	private async removeExpired(
		{ topic, retention: { strategy, maxAgeMs }, periodMs, signal }: SweepTurn,
		listed: readonly ListedSubscription[],
	): Promise<void> {
		const { store, serverClock, counted, expired, failed } = this.options;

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
			failed(topic, cause);
		}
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

function parkingAgeOf(entry: TopologyEntry): number | undefined {
	const { settings } = entry;
	if (entry.state === "retired" || !("parkingAgeMs" in settings))
		return undefined;

	if (settings.delivery === DeliveryMode.Broadcast) return undefined;

	return settings.parkingAgeMs;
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
